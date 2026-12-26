// Reader for MAX scene files (.max) – own implementation from analysing files (no public format
// description; no foreign code used). What a .max file is:
//   - a Compound File (OLE structured storage, like old Office files): a FAT of sectors holding named streams
//   - the stream "Scene": a tree of chunks (u16 id, u32 length incl. header, top bit = container; length 0 → u64
//     length follows, top bit = container). Its root holds one chunk per scene object (nodes, objects, controllers,
//     materials, maps, parameter blocks …); the chunk id is an index into "ClassDirectory3" (class id, super class
//     id, name), objects refer to each other by their position in that list (chunk 0x2034: slot order,
//     0x2035: count + (slot, index) pairs)
//   - system unit: the Scene object (class 2222:0) > 0x8520 (u32 unit, f32 scale); "FileAssetMetaData3": external
//     files (GUID → path)
// Read here: nodes (name, parent, transform from Position/Rotation/Scale or Look At controllers, object offset, wire colour,
// hidden layer; keys of Bezier Float / Bezier Scale controllers → maxTransformAt),
// cameras (free, target, physical, a render plugin's physical camera: field of view and its axis, target distance;
// render output aspect),
// lights (standard, photometric, a render plugin's area light: type, on, colour, intensity, cone, size),
// Editable Mesh / Editable Poly (vertices, faces, smoothing groups, material IDs, UV channel 1), materials
// (Physical Material, a render plugin's material and Standard parameters, Multi/Sub-Object, the 24×24 preview swatch of
// any other material as colour; a render plugin's edges map in a bump slot → rounded edges) and
// bitmap file names. Modifiers are not evaluated: objects whose stack changes the geometry (Shell, Extrude,
// TurboSmooth …) are left out and reported; Smooth / UVW Map are harmless and skipped.
//
// Modifier stacks that max-modifiers.js can evaluate (Extrude on splines, Shell) are rebuilt from their parameters.
//
// Pure functions – runs in a worker (max-worker.js) and in Node (tests). Positions stay in file units (the importer
// scales to mm), Z up.

import { creaseCornerNormals } from '../crease-normals.js';
import { readShape, extrude, shell, primitive, polyToRaw, gizmoSpace, bend, tessellate, ffd, noise, editPoly, turboSmooth, capHoles, sweepSplines, unwrapUVs, normalFaces } from './max-modifiers.js';

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** Is this a compound file (all .max files are)? */
export function isCompoundFile(buffer) {
    if (buffer.byteLength < 512) return false;
    const b = new Uint8Array(buffer, 0, 8);
    return CFB_MAGIC.every((v, i) => b[i] === v);
}

// --- compound file ---

const END = 0xfffffffa;   // ≥: free / end of chain / FAT / DIFAT sector markers

/** Streams of a compound file: stream(name) → Uint8Array (a view into the file when its sectors are in order) */
export function openCompound(buffer) {
    const dv = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const shift = dv.getUint16(30, true), sectorSize = 1 << shift, miniSize = 1 << dv.getUint16(32, true);
    const fatCount = dv.getUint32(44, true), dirStart = dv.getUint32(48, true), miniCutoff = dv.getUint32(56, true);
    const miniFatStart = dv.getUint32(60, true), miniFatCount = dv.getUint32(64, true);
    let difat = dv.getUint32(68, true);
    const offset = s => (s + 1) * sectorSize;
    // FAT: sector numbers from the header (109) and the DIFAT chain
    const fatSectors = [];
    for (let i = 0; i < 109 && fatSectors.length < fatCount; i++) fatSectors.push(dv.getUint32(76 + i * 4, true));
    for (let guard = 0; difat < END && fatSectors.length < fatCount && guard < 1e6; guard++) {
        const o = offset(difat);
        for (let i = 0; i < sectorSize / 4 - 1 && fatSectors.length < fatCount; i++) fatSectors.push(dv.getUint32(o + i * 4, true));
        difat = dv.getUint32(o + sectorSize - 4, true);
    }
    const perSector = sectorSize / 4;
    const fat = new Uint32Array(fatSectors.length * perSector);
    fatSectors.forEach((s, i) => { const o = offset(s); for (let j = 0; j < perSector; j++) fat[i * perSector + j] = dv.getUint32(o + j * 4, true); });
    const chain = (start, table, limit) => {
        const out = [];
        for (let s = start; s < END; s = table[s]) {
            if (s >= table.length || out.length > limit) throw new Error('MAX: broken sector chain');
            out.push(s);
        }
        return out;
    };
    const maxSectors = Math.ceil(buffer.byteLength / sectorSize) + 1;
    // bytes of a chain: a view when the sectors follow each other (large Scene streams – no copy), else a copy
    const readChain = (start, size) => {
        const sectors = chain(start, fat, maxSectors);
        const n = Math.min(size, sectors.length * sectorSize);
        let inOrder = true;
        for (let i = 1; i < sectors.length && inOrder; i++) inOrder = sectors[i] === sectors[i - 1] + 1;
        if (inOrder && sectors.length) return bytes.subarray(offset(sectors[0]), offset(sectors[0]) + n);
        const out = new Uint8Array(n);
        sectors.forEach((s, i) => { const len = Math.min(sectorSize, n - i * sectorSize); if (len > 0) out.set(bytes.subarray(offset(s), offset(s) + len), i * sectorSize); });
        return out;
    };
    const dir = readChain(dirStart, Infinity);
    const ddv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
    const entries = [];
    for (let o = 0; o + 128 <= dir.length; o += 128) {
        const nameLen = ddv.getUint16(o + 64, true);
        let name = '';
        for (let i = 0; i + 2 < nameLen; i += 2) name += String.fromCharCode(ddv.getUint16(o + i, true));
        // stream size: 64-bit field, version 3 files use only the low half
        entries.push({ name, type: dir[o + 66], start: ddv.getUint32(o + 116, true), size: ddv.getUint32(o + 120, true) + (shift > 9 ? ddv.getUint32(o + 124, true) * 2 ** 32 : 0) });
    }
    const root = entries[0];
    let mini = null, miniFat = null;
    const miniStream = () => {
        if (mini) return;
        mini = readChain(root.start, root.size);
        const raw = miniFatCount ? readChain(miniFatStart, miniFatCount * sectorSize) : new Uint8Array(0);
        const mdv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        miniFat = new Uint32Array(raw.length / 4);
        for (let i = 0; i < miniFat.length; i++) miniFat[i] = mdv.getUint32(i * 4, true);
    };
    const stream = name => {
        // names may carry a leading control character (\x05SummaryInformation)
        const e = entries.find(x => x.type === 2 && x.name.replace(/^[\x00-\x1f]/, '') === name);
        if (!e) return null;
        if (e.size >= miniCutoff) return readChain(e.start, e.size);
        miniStream();
        const sectors = chain(e.start, miniFat, mini.length / miniSize + 1);
        const out = new Uint8Array(e.size);
        sectors.forEach((s, i) => { const len = Math.min(miniSize, e.size - i * miniSize); if (len > 0) out.set(mini.subarray(s * miniSize, s * miniSize + len), i * miniSize); });
        return out;
    };
    return { stream, names: entries.filter(e => e.type === 2).map(e => e.name) };
}

// --- chunks ---

/** Chunk lists of one stream; children are parsed on demand (meshes hold hundreds of thousands of sub-chunks) */
class Chunks {
    constructor(bytes) {
        this.b = bytes;
        this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    /** Chunks between start and end, or null when the bytes are no valid chunk list */
    list(start = 0, end = this.b.length) {
        const out = [];
        const dv = this.dv;
        let o = start;
        while (o + 6 <= end) {
            const id = dv.getUint16(o, true);
            let len = dv.getUint32(o + 2, true), head = 6, container;
            if (len === 0) {
                if (o + 14 > end) return null;
                const lo = dv.getUint32(o + 6, true), hi = dv.getUint32(o + 10, true);
                container = (hi & 0x80000000) !== 0;
                len = (hi & 0x7fffffff) * 2 ** 32 + lo;
                head = 14;
            } else {
                container = (len & 0x80000000) !== 0;
                len &= 0x7fffffff;
            }
            if (len < head || o + len > end) return null;
            out.push({ id, start: o + head, end: o + len, container });
            o += len;
        }
        return o === end ? out : null;
    }
    children(c) {
        if (!c?.container) return [];
        return (c.kids ??= this.list(c.start, c.end) || []);
    }
    child(c, id) {
        return this.children(c).find(k => k.id === id) || null;
    }
    size(c) { return c ? c.end - c.start : 0; }
    u32(c, k = 0) { return this.dv.getUint32(c.start + k * 4, true); }
    i32(c, k = 0) { return this.dv.getInt32(c.start + k * 4, true); }
    f32(c, k = 0) { return this.dv.getFloat32(c.start + k * 4, true); }
    floats(c, n, from = 0) { const a = []; for (let i = 0; i < n; i++) a.push(this.dv.getFloat32(c.start + from + i * 4, true)); return a; }
    /** UTF-16 text of a leaf chunk (without trailing zeros) */
    text(c) {
        if (!c) return '';
        let s = '';
        for (let o = c.start; o + 1 < c.end; o += 2) {
            const ch = this.dv.getUint16(o, true);
            if (!ch) break;
            s += String.fromCharCode(ch);
        }
        return s;
    }
}

// --- class ids (stable across languages; the names in the file are localised). A class id is unique only
// together with its super class (Node, Scanline Renderer and Grid Reference all have 1:0) ---

const cid = (superId, a, b = 0) => `${(a >>> 0).toString(16)}:${(b >>> 0).toString(16)}/${superId.toString(16)}`;
const CLASS = {
    node: cid(0x1, 0x1), editableMesh: cid(0x10, 0xe44f10b3), triMesh: cid(0x10, 0x9), editablePoly: cid(0x10, 0x1bf8338d, 0x192f6098),
    prs: cid(0x9008, 0x2005), lookAt: cid(0x9008, 0x2006), positionXYZ: cid(0x900b, 0x118f7e02, 0xffee238a), eulerXYZ: cid(0x900c, 0x2012),
    positionList: cid(0x900b, 0x4b4b1002), rotationList: cid(0x900c, 0x4b4b1003), scaleList: cid(0x900d, 0x4b4b1004),
    scaleXYZ: cid(0x900d, 0x118f7c01, 0xfeee238b), layer: cid(0x10f0, 0x7e9858fe, 0x1dba1df0),
    physical: cid(0xc00, 0x3d6b1cec, 0xdeadc001), multiSub: cid(0xc00, 0x200), standard: cid(0xc00, 0x2), bitmap: cid(0xc10, 0x240), uvGen: cid(0xc20, 0x100),
    pluginMtl: cid(0xc00, 0x37bf3f2f, 0x7034695c),   // a render plugin's material: its maps as own references (see material)
    smooth: cid(0x810, 0xf8613), normal: cid(0x810, 0xf8614), uvwMap: cid(0x810, 0xf72b1), unwrap: cid(0x810, 0x2df2e3a, 0x72ba4e1f), text: cid(0x40, 0x1993),
    extrude: cid(0x810, 0xa0), shell: cid(0x810, 0x3b9b1a16, 0x6d84e8d0), bend: cid(0x810, 0x10), ffd4: cid(0x810, 0x21325596, 0x2cd10bd8),
    turboSmooth: cid(0x810, 0xd727b3e, 0x491d29a7), meshSmooth: cid(0x810, 0x32, 0x7f9e), noise: cid(0x810, 0xf997b124), editPoly: cid(0x810, 0x79aa6e1d, 0x71a075b7), optimize: cid(0x810, 0xc4d31),
    freeCamera: cid(0x20, 0x1001), targetCamera: cid(0x20, 0x1002), physicalCamera: cid(0x20, 0x46697218, 0x28e8008d),
    pluginCamera: cid(0x20, 0x405e3fee, 0x4f6513be),
    renderSettings: cid(0x1010, 0xee448b23), scene: cid(0x100, 0x2222),
    pluginLight: cid(0x30, 0x3c5575a1, 0x5fd602df),   // a render plugin's area light (plane, sphere, disc …)
    pluginPlane: cid(0x10, 0x628140f6, 0x3bdb0e0c),   // a render plugin's infinite plane (the studio floor)
    matteShadow: cid(0xc00, 0x260), output: cid(0xc40, 0x100), tessellate: cid(0x810, 0xa3b26ff2),
    pluginRenderer: cid(0xf00, 0x73bab286, 0x77f8fd0c),   // the render plugin (version of the test files) – its settings
    edgesTex: cid(0xc10, 0x275b64b5, 0x10d60363),        // a render plugin's edges map (rounded corners in a bump slot)
};
// standard lights (old parameter block in slot 0)
const STANDARD_LIGHTS = new Map([
    [cid(0x30, 0x1011), 'omni'], [cid(0x30, 0x1012), 'spot'], [cid(0x30, 0x1014), 'spot'],   // Omni, Target Spot, Free Spot
    [cid(0x30, 0x1013), 'directional'], [cid(0x30, 0x1015), 'directional'],                  // Free Direct, Target Direct
]);
// photometric lights: one class per emitter shape, free and target (Target Light / Free Light = point)
const PHOTOMETRIC_LIGHTS = new Map([
    [cid(0x30, 0x32375fcc, 0x0b025cf0), 'point'], [cid(0x30, 0x658d4f97, 0x72cd4259), 'point'],
    [cid(0x30, 0x78207401, 0x357f1d58), 'line'], [cid(0x30, 0x45076885, 0x40791449), 'line'],
    [cid(0x30, 0x36507d92, 0x105a1a47), 'rect'], [cid(0x30, 0x71794f9d, 0x70ae52f2), 'rect'],
    [cid(0x30, 0x5bcc6d42, 0x0c4f430e), 'disc'], [cid(0x30, 0x38732348, 0x201758b3), 'disc'],
    [cid(0x30, 0x7ca93582, 0x1abb6b32), 'sphere'], [cid(0x30, 0x33fc7ae9, 0x54433dc5), 'sphere'],
    [cid(0x30, 0x46f634e3, 0x0a327aaf), 'cylinder'], [cid(0x30, 0x7c8b5b10, 0x4bd33e86), 'cylinder'],
]);
// primitives rebuilt from their parameters (max-modifiers.js)
const PRIMITIVES = new Map([
    [cid(0x10, 0x10), 'box'], [cid(0x10, 0x11), 'sphere'], [cid(0x10, 0x12), 'cylinder'], [cid(0x10, 0x20), 'torus'],
    [cid(0x10, 0xa86c23dd), 'cone'], [cid(0x10, 0, 0x7f9e), 'geosphere'], [cid(0x10, 0x76bf318a, 0x4bf37b10), 'pyramid'],
]);
const DERIVED = 0x2032;   // derived object (modifier stack) – not in the class directory
const GEOMETRY = new Set([CLASS.editableMesh, CLASS.triMesh, CLASS.editablePoly]);
// smoothing / UVs only, or fewer faces of the same shape (Optimize)
const HARMLESS_MODIFIERS = new Set([CLASS.smooth, CLASS.uvwMap, CLASS.optimize]);
// not seen in a test file yet (class id unknown) – recognised by their English names: same shape with finer faces
// (Subdivide; Tessellate rounds slightly when its tension is set → approximated), Cap Holes rebuilt
const BY_NAME = { Subdivide: { type: 'none' }, 'Cap Holes': { type: 'capholes' }, 'UVW Xform': { type: 'none' } };
// geometry classes that render nothing of their own: camera/light targets, a render plugin's infinite plane (our ground)
const NOT_RENDERED = new Set([cid(0x10, 0x1020), CLASS.pluginPlane]);
const SUPER = { geometry: 0x10, shape: 0x40, helper: 0x50, light: 0x30, camera: 0x20, modifier: 0x810 };

// system unit (Scene object 0x8520) → mm
const UNIT_MM = [25.4, 304.8, 1609344, 1, 10, 1000, 1e6];   // inches, feet, miles, mm, cm, m, km

/**
 * Scene description of a .max file (everything except the mesh data).
 * @param {ArrayBuffer} buffer
 * @param {(bytes: Uint8Array) => Promise<Uint8Array>} gunzip for files saved with "Compress on save"
 */
export async function describeMax(buffer, gunzip) {
    const cfb = openCompound(buffer);
    const read = async name => {
        const s = cfb.stream(name);
        if (s && s.length > 2 && s[0] === 0x1f && s[1] === 0x8b) return gunzip(s);   // compressed scene
        return s;
    };
    // a material library (.mat) has the same object list in "MatLib" instead of "Scene"
    const sceneBytes = await read('Scene') || await read('MatLib');
    if (!sceneBytes) throw new Error('MAX: no scene in the file');
    const isLibrary = !cfb.stream('Scene');
    const classBytes = await read('ClassDirectory3') || await read('ClassDirectory2') || await read('ClassDirectory');
    if (!classBytes) throw new Error('MAX: no class directory');

    // class directory: index → { id, superId, name }
    const cc = new Chunks(classBytes);
    const classes = (cc.list() || []).map(e => {
        const h = cc.child(e, 0x2060), n = cc.child(e, 0x2042);
        return h ? { id: cid(cc.u32(h, 3), cc.u32(h, 1), cc.u32(h, 2)), superId: cc.u32(h, 3), name: cc.text(n) } : { id: '', superId: 0, name: '' };
    });
    // unit
    // (until Oct. 2026 read from Config 0x2090 – a guess from two files; it stays 0 whatever the unit – checked with
    // copies saved in other units: a file in centimetres came in 2.54× too large, one in inches 2.54× too small)
    let unitMm = UNIT_MM[0];
    // external files: GUID → path (Bitmap textures)
    const assets = new Map();
    // FileAssetMetaData3: GUID, type, path, resolved path; FileAssetMetaData2 (older files, material libraries): GUID,
    // type, path
    const assetV3 = await read('FileAssetMetaData3');
    const assetBytes = assetV3 || await read('FileAssetMetaData2');
    if (assetBytes) {
        const dv = new DataView(assetBytes.buffer, assetBytes.byteOffset, assetBytes.byteLength);
        let o = 0;
        const str = () => {
            const n = dv.getUint32(o, true);
            let s = '';
            for (let i = 0; i < n; i++) { const ch = dv.getUint16(o + 4 + i * 2, true); if (ch) s += String.fromCharCode(ch); }
            o += 4 + n * 2 + 2;
            return s;
        };
        try {
            while (o + 20 <= assetBytes.length) {
                const guid = hex(assetBytes.subarray(o, o + 16));
                o += 16;
                str();                // type ("Bitmap", "RenderOutput" …)
                const path = str();
                if (assetV3) str();   // second path (resolved)
                assets.set(guid, path);
            }
        } catch { /* layout of another version: textures stay unnamed */ }
    }

    const sc = new Chunks(sceneBytes);
    const top = sc.list();
    if (!top?.length || !top[0].container) throw new Error('MAX: unknown scene layout');
    const objects = sc.children(top[0]);
    const classOf = i => (objects[i] ? classes[objects[i].id] ?? null : null);
    const idOf = i => classOf(i)?.id ?? '';
    const refsCache = new Map();
    // references of an object: Map slot → object index
    const refs = i => {
        if (refsCache.has(i)) return refsCache.get(i);
        const out = new Map();
        const c = objects[i];
        const r = c && sc.children(c).find(k => k.id === 0x2034 || k.id === 0x2035);
        if (r) {
            const n = sc.size(r) / 4;
            if (r.id === 0x2034) for (let k = 0; k < n; k++) { const x = sc.i32(r, k); if (x >= 0) out.set(k, x); }
            else for (let k = 1; k + 1 < n; k += 2) { const x = sc.i32(r, k + 1); if (x >= 0) out.set(sc.i32(r, k), x); }
        }
        refsCache.set(i, out);
        return out;
    };
    const ref = (i, slot) => refs(i).get(slot) ?? -1;
    // system unit: type (0 inches, 1 feet, 2 miles, 3 mm, 4 cm, 5 m, 6 km) × scale (1 unit = scale × type)
    objects.forEach((c, i) => {
        if (idOf(i) !== CLASS.scene) return;
        const u = sc.child(c, 0x8520);
        if (u && sc.size(u) >= 8 && UNIT_MM[sc.u32(u)]) unitMm = UNIT_MM[sc.u32(u)] * (sc.f32(u, 1) > 0 ? sc.f32(u, 1) : 1);
    });
    // left out: modifiers / object classes by name (counted per scene node), unknown transform controllers
    const unsupported = { modifiers: new Map(), objects: new Map(), controllers: new Map(), approx: new Map(), nodes: 0 };
    const count = (map, key) => map.set(key, (map.get(key) || 0) + 1);

    // --- controllers ---
    // value of a float controller (Bezier/linear float: 0x7127 > 0x2501, or 0x2501 directly)
    const valueChunk = (i, id) => {
        const c = objects[i];
        if (!c) return null;
        const keys = sc.child(c, 0x7127);
        return (keys && sc.child(keys, id)) || sc.child(c, id);
    };
    const floatValue = i => { const v = valueChunk(i, 0x2501); return v && sc.size(v) >= 4 ? sc.f32(v) : 0; };
    // keys: Bezier Float 0x2525 – 28 bytes per key: i32 time (ticks, 4800 per second), u32 flags (tangent type in bits
    // 7–9, out bits 10–12: 0 smooth, 1 linear, 2 step, 3 fast, 4 slow, 5 custom, 6 flat, 7 auto – the test files: 5 with
    // stored tangents 0), f32 value, f32 in / out tangent (slope per tick, assumed), f32 in / out length (fraction of the
    // interval, < 0 = ⅓); Bezier Scale 0x2528 – 148 bytes per key: time, flags, scale xyz, axis quaternion, tangents (not
    // read). Other key chunks (linear, TCB …: not in a test file yet) → reported as controllers whose keys are not read.
    const keyTicks = new Set();   // times of all keys that change a value (ticks)
    const keyChunk = (i, id) => valueChunk(i, id);
    const otherKeys = i => {
        const c = objects[i];
        const holder = c && (sc.child(c, 0x7127) || c);
        return !!holder && sc.children(holder).some(k => !k.container && k.id >= 0x2520 && k.id <= 0x2531 && k.id !== 0x2525 && k.id !== 0x2528 && sc.size(k) > 0);
    };
    // float channel: { v } (constant) or { v, keys: { t, v, inT, outT, inL, outL, inType, outType } } (changing)
    const floatChannel = i => {
        const v = floatValue(i);
        const k = i >= 0 ? keyChunk(i, 0x2525) : null;
        const n = k ? Math.floor(sc.size(k) / 28) : 0;
        if (!n) {
            if (i >= 0 && otherKeys(i) && reportControllers) count(unsupported.controllers, `${classOf(i)?.name || '?'} (keys)`);
            return { v };
        }
        const dv = sc.dv;
        const keys = { t: [], v: [], inT: [], outT: [], inL: [], outL: [], inType: [], outType: [] };
        for (let j = 0, o = k.start; j < n; j++, o += 28) {
            const flags = dv.getUint32(o + 4, true);
            keys.t.push(dv.getInt32(o, true));
            keys.v.push(dv.getFloat32(o + 8, true));
            keys.inT.push(dv.getFloat32(o + 12, true)); keys.outT.push(dv.getFloat32(o + 16, true));
            keys.inL.push(dv.getFloat32(o + 20, true)); keys.outL.push(dv.getFloat32(o + 24, true));
            keys.inType.push((flags >>> 7) & 7); keys.outType.push((flags >>> 10) & 7);
        }
        if (keys.v.every(x => x === keys.v[0])) return { v: keys.v[0] };   // keys that change nothing
        for (const t of keys.t) keyTicks.add(t);
        return { v, keys };
    };
    const position = i => {
        if (i < 0) return [0, 0, 0];
        const id = idOf(i);
        if (id === CLASS.positionXYZ) return [0, 1, 2].map(k => floatValue(ref(i, k)));
        if (id === CLASS.positionList) {   // sum of the list's controllers (weights ignored)
            const p = [0, 0, 0];
            for (const [, x] of refs(i)) { if (classOf(x)?.superId !== 0x900b) continue; const q = position(x); p[0] += q[0]; p[1] += q[1]; p[2] += q[2]; }
            return p;
        }
        if (otherKeys(i) && reportControllers) count(unsupported.controllers, `${classOf(i)?.name || '?'} (keys)`);
        const v = valueChunk(i, 0x2503);   // Bezier / linear / TCB position: point3
        if (v && sc.size(v) >= 12) return sc.floats(v, 3);
        if (reportControllers) count(unsupported.controllers, classOf(i)?.name || '?');
        return [0, 0, 0];
    };
    // rotation: { euler: [x, y, z] (radians), order } or { quat: [x, y, z, w] (standard sense) }
    const rotation = i => {
        if (i < 0) return { quat: [0, 0, 0, 1] };
        const id = idOf(i);
        if (id === CLASS.eulerXYZ) {
            const o = sc.child(objects[i], 0x1003);
            return { euler: [0, 1, 2].map(k => floatValue(ref(i, k))), order: o && sc.size(o) >= 4 ? sc.u32(o) : 0 };
        }
        if (id === CLASS.rotationList) return { list: [...refs(i).values()].filter(x => classOf(x)?.superId === 0x900c).map(rotation) };
        if (otherKeys(i) && reportControllers) count(unsupported.controllers, `${classOf(i)?.name || '?'} (keys)`);
        const v = valueChunk(i, 0x2504);   // Bezier / linear / TCB rotation: quaternion (MAX: opposite angle sense)
        if (v && sc.size(v) >= 16) { const [x, y, z, w] = sc.floats(v, 4); return { quat: [-x, -y, -z, w] }; }
        if (reportControllers) count(unsupported.controllers, classOf(i)?.name || '?');
        return { quat: [0, 0, 0, 1] };
    };
    // scale: [x, y, z] + axis quaternion
    const scale = i => {
        if (i < 0) return { scale: [1, 1, 1], axis: [0, 0, 0, 1] };
        if (idOf(i) === CLASS.scaleXYZ) return { scale: [0, 1, 2].map(k => floatValue(ref(i, k))), axis: [0, 0, 0, 1] };   // three float controllers
        if (idOf(i) === CLASS.scaleList) {
            const s = [1, 1, 1];
            for (const [, x] of refs(i)) { if (classOf(x)?.superId !== 0x900d) continue; const q = scale(x).scale; s[0] *= q[0]; s[1] *= q[1]; s[2] *= q[2]; }
            return { scale: s, axis: [0, 0, 0, 1] };
        }
        const v = valueChunk(i, 0x2505);
        if (v && sc.size(v) >= 28) { const f = sc.floats(v, 7); return { scale: f.slice(0, 3), axis: [-f[3], -f[4], -f[5], f[6]] }; }
        return { scale: [1, 1, 1], axis: [0, 0, 0, 1] };
    };
    // animated controllers (null = constant – the values above): the importer samples them (maxTransformAt)
    //   position: { xyz: [channel × 3] } | { list: [position node | { fixed: [x, y, z] }] }
    //   rotation: { euler: [channel × 3], order } | { list: [rotation node | { fixed: rotation }] }
    //   scale: { xyz: [channel × 3] } | { bezier: [{ t, step, linear, scale, axis }] } | { list: [scale node | { fixed: { scale, axis } }] }
    const positionAnim = i => {
        const id = idOf(i);
        if (id === CLASS.positionXYZ) { const xyz = [0, 1, 2].map(k => floatChannel(ref(i, k))); return xyz.some(c => c.keys) ? { xyz } : null; }
        if (id === CLASS.positionList) {
            const list = [...refs(i).values()].filter(x => classOf(x)?.superId === 0x900b).map(x => positionAnim(x) || { fixed: position(x) });
            return list.some(x => !x.fixed) ? { list } : null;
        }
        return null;
    };
    const rotationAnim = i => {
        const id = idOf(i);
        if (id === CLASS.eulerXYZ) {
            const euler = [0, 1, 2].map(k => floatChannel(ref(i, k)));
            if (!euler.some(c => c.keys)) return null;
            const o = sc.child(objects[i], 0x1003);
            return { euler, order: o && sc.size(o) >= 4 ? sc.u32(o) : 0 };
        }
        if (id === CLASS.rotationList) {
            const list = [...refs(i).values()].filter(x => classOf(x)?.superId === 0x900c).map(x => rotationAnim(x) || { fixed: rotation(x) });
            return list.some(x => !x.fixed) ? { list } : null;
        }
        return null;
    };
    const scaleAnim = i => {
        const id = idOf(i);
        if (id === CLASS.scaleXYZ) { const xyz = [0, 1, 2].map(k => floatChannel(ref(i, k))); return xyz.some(c => c.keys) ? { xyz } : null; }
        if (id === CLASS.scaleList) {
            const list = [...refs(i).values()].filter(x => classOf(x)?.superId === 0x900d).map(x => scaleAnim(x) || { fixed: scale(x) });
            return list.some(x => !x.fixed) ? { list } : null;
        }
        const k = i >= 0 ? keyChunk(i, 0x2528) : null;
        const n = k ? Math.floor(sc.size(k) / 148) : 0;
        if (n < 2) return null;
        const keys = [];
        for (let j = 0, o = k.start; j < n; j++, o += 148) {
            const flags = sc.dv.getUint32(o + 4, true), out = (flags >>> 10) & 7;
            const f = Array.from({ length: 7 }, (_, q) => sc.dv.getFloat32(o + 8 + q * 4, true));
            keys.push({ t: sc.dv.getInt32(o, true), step: out === 2, linear: out === 1, scale: f.slice(0, 3), axis: [-f[3], -f[4], -f[5], f[6]] });
        }
        const same = (a, b) => a.every((x, q) => x === b[q]);
        if (keys.every(x => same(x.scale, keys[0].scale) && same(x.axis, keys[0].axis))) return null;
        for (const x of keys) keyTicks.add(x.t);
        return { bezier: keys };
    };
    let reportControllers = true;   // only for nodes that are shown (lights, cameras … do not matter)
    const transform = (i, report) => {
        reportControllers = report;
        try { return transformOf(i); } finally { reportControllers = true; }
    };
    const transformOf = i => {
        const id = idOf(i);
        if (id === CLASS.prs) {
            const s = scale(ref(i, 2));
            const out = { position: position(ref(i, 0)), rotation: rotation(ref(i, 1)), scale: s.scale, scaleAxis: s.axis };
            const anim = { position: positionAnim(ref(i, 0)), rotation: rotationAnim(ref(i, 1)), scale: scaleAnim(ref(i, 2)) };
            if (anim.position || anim.rotation || anim.scale) out.anim = anim;
            return out;
        }
        // Look At (target cameras/lights): 0 target node, 1 position, 2 roll (radians), 3 scale – the orientation follows
        // from the target (the importer builds it; lookAt.target: object index here, node index in the result)
        if (id === CLASS.lookAt) {
            const out = { position: position(ref(i, 1)), rotation: { quat: [0, 0, 0, 1] }, scale: [1, 1, 1], scaleAxis: [0, 0, 0, 1], lookAt: { target: ref(i, 0), roll: floatValue(ref(i, 2)) } };
            const roll = floatChannel(ref(i, 2)), anim = { position: positionAnim(ref(i, 1)), roll: roll.keys ? roll : null };
            if (anim.position || anim.roll) out.anim = anim;
            return out;
        }
        if (i >= 0 && reportControllers) count(unsupported.controllers, classOf(i)?.name || '?');
        return { position: [0, 0, 0], rotation: { quat: [0, 0, 0, 1] }, scale: [1, 1, 1], scaleAxis: [0, 0, 0, 1] };
    };

    // --- materials ---
    const materials = [], materialOf = new Map(), textures = [], textureOf = new Map();
    // parameter block 2: id → { type, at (byte offset of the value), chunk }, plus the reference slot of map params
    const paramBlock = i => {
        const params = new Map();
        const c = objects[i];
        if (!c) return params;
        let slot = 0;
        for (const k of sc.children(c)) {
            // 0x100e (MAX 2020), 0x000e (MAX 2009) – 15 byte head; 0x000a (older libraries) – 11 byte head
            const head = k.id === 0x000a ? 11 : 15;
            if ((k.id !== 0x100e && k.id !== 0x000e && k.id !== 0x000a) || k.container || sc.size(k) < head) continue;
            const id = sc.dv.getUint16(k.start, true), type = sc.dv.getUint32(k.start + 2, true);
            const p = { type, at: k.start + head, end: k.end };
            if (type === 15 || type === 14) p.slot = slot++;   // texmap / material: references in parameter order
            params.set(id, p);
        }
        return params;
    };
    // parameter block (version 1, older modifiers such as Extrude, standard lights): index → number or [x, y, z]
    // (0x0002 { 0x0003 index, 0x0100 float | 0x0101 int | 0x0102 colour | 0x0103 point3 })
    const paramBlock1 = i => {
        const out = new Map();
        const c = objects[i];
        if (!c) return out;
        for (const k of sc.children(c)) {
            if (k.id !== 0x0002 || !k.container) continue;
            const idx = sc.child(k, 0x0003), f = sc.child(k, 0x0100), n = sc.child(k, 0x0101), v = sc.child(k, 0x0103), c3 = sc.child(k, 0x0102);
            if (!idx) continue;
            if (f && sc.size(f) >= 4) out.set(sc.u32(idx), sc.f32(f));
            else if (n && sc.size(n) >= 4) out.set(sc.u32(idx), sc.i32(n));
            else if (v && sc.size(v) >= 12) out.set(sc.u32(idx), sc.floats(v, 3));   // point3
            else if (c3 && sc.size(c3) >= 12) out.set(sc.u32(idx), sc.floats(c3, 3));   // colour (0–1)
        }
        return out;
    };
    // colours: type 23 (RGBA float, newer files) or 2 (RGB, older ones)
    const isColor = t => t === 23 || t === 2;
    const pFloat = (P, id, d) => { const p = P.get(id); return p && p.end - p.at >= 4 && !isColor(p.type) ? sc.dv.getFloat32(p.at, true) : d; };
    const pInt = (P, id, d) => { const p = P.get(id); return p && p.end - p.at >= 4 ? sc.dv.getInt32(p.at, true) : d; };
    const pColor = (P, id) => { const p = P.get(id); return p && isColor(p.type) && p.end - p.at >= 12 ? [0, 1, 2].map(k => sc.dv.getFloat32(p.at + k * 4, true)) : null; };
    // number of entries of a table parameter (type with 0x800 – u32 count, then the entries) of parameter block i
    const tabCount = (i, id) => { const p = paramBlock(i).get(id); return p && (p.type & 0x800) && p.end - p.at >= 4 ? sc.dv.getUint32(p.at, true) : 0; };
    // texture of a map (Bitmap: file name via the asset GUID); other maps → null
    // texture of a map (Bitmap): file name via the asset GUID (0x1260 > 0x0002 in its parameter block → FileAssetMetaData3)
    // or, in older files without that stream (MAX 2009), the path in the parameter block's bitmap info (0x0003 > 0x1230);
    // its placement (Coordinates: slot 0, old parameter block – 0/1 offset U/V, 2/3 tiling U/V, 4/5/6 angle U/V/W
    // in radians, 7 blur; checked against a demo scene's settings) → { offset, tiling, angle }; other maps → -1
    const texture = i => {
        if (i < 0 || idOf(i) !== CLASS.bitmap) return -1;
        if (textureOf.has(i)) return textureOf.get(i);
        let file = '';
        const find = (c, id, sub, test) => {
            for (const k of sc.children(c)) {
                if (k.id === id && k.container) { const g = sc.child(k, sub); if (g && test(g)) return g; }
                if (k.container) { const r = find(k, id, sub, test); if (r) return r; }
            }
            return null;
        };
        for (const [, x] of refs(i)) {
            if (!objects[x]?.container) continue;
            const g = find(objects[x], 0x1260, 0x0002, k => sc.size(k) === 16);
            const guid = g ? hex(sc.b.subarray(g.start, g.end)) : null;
            if (guid && assets.has(guid)) { file = assets.get(guid); break; }
        }
        if (!file) for (const [, x] of refs(i)) {
            const path = objects[x]?.container ? find(objects[x], 0x0003, 0x1230, k => sc.size(k) > 2) : null;
            if (path) { file = sc.text(path); break; }
        }
        const placement = [...refs(i).values()].find(x => idOf(x) === CLASS.uvGen);
        const P = placement != null ? paramBlock1(ref(placement, 0)) : new Map();
        const num = (k, d) => (typeof P.get(k) === 'number' ? P.get(k) : d);
        const t = file ? textures.push({ file, offset: [num(0, 0), num(1, 0)], tiling: [num(2, 1), num(3, 1)], angle: num(6, 0), object: i }) - 1 : -1;
        textureOf.set(i, t);
        return t;
    };
    // the material's base block (name 0x4001, preview 0x4200): 0x0100 or 0x4000 – 0x5431 in a render plugin's material
    // (newer versions; its name was read as empty)
    const mtlBase = c => sc.child(c, 0x0100) || sc.child(c, 0x4000) || sc.child(c, 0x5431);
    // preview swatch of a material (MtlBase 0x0100 > 0x4200: size × size pixels, BGR like Windows bitmaps) → average
    // of the centre (sRGB 0–1)
    const swatch = c => {
        const base = mtlBase(c);
        const img = base && sc.child(base, 0x4200), sz = base && sc.child(base, 0x4210);
        const n = sz ? sc.u32(sz) : 24;
        if (!img || sc.size(img) < n * n * 3) return null;
        const sum = [0, 0, 0];
        let k = 0;
        for (let y = Math.floor(n * 0.3); y < Math.ceil(n * 0.6); y++) for (let x = Math.floor(n * 0.3); x < Math.ceil(n * 0.6); x++, k++)
            for (let ch = 0; ch < 3; ch++) sum[ch] += sc.b[img.start + (y * n + x) * 3 + ch];
        return k ? [sum[2], sum[1], sum[0]].map(v => v / k / 255) : null;
    };
    // a render plugin's edges map in a bump slot: rounded corners (shading only) → { radius (file units), corners, amount }.
    // Parameter block 2 (the reference after its placement): 0x00 world width, 0x03 pixel width, 0x04 width type
    // (0 world, 1 pixels – the lines only, the radius is always in world units), 0x05 edge colour, 0x09 corners (0 convex
    // and concave, 1 convex only, 2 concave only), 0x0a radius; 0x07/0x08 on in every file seen (one of them "same
    // object only" – rounding only along edges of the object itself, what RINDR does anyway). Older versions without
    // 0x0a round with the world width. Ids from files and material libraries (all with radius = world width).
    // amount = the bump slot's amount (1 = full) – RINDR's edgeStrength (it scales the tilt like the bump)
    const edgeRounding = (i, amount = 1) => {
        if (i < 0 || idOf(i) !== CLASS.edgesTex) return null;
        const pb = [...refs(i).values()].find(x => classOf(x)?.superId === 0x82);
        const P = pb != null ? paramBlock(pb) : new Map();
        const radius = pFloat(P, 0x0a, pFloat(P, 0x00, 0));
        return radius > 0 ? { radius, corners: pInt(P, 0x09, 0), amount } : null;
    };
    const materialName = c => { const base = mtlBase(c); return base ? sc.text(sc.child(base, 0x4001)) : ''; };
    const material = i => {
        if (i < 0 || !objects[i]) return -1;
        if (materialOf.has(i)) return materialOf.get(i);
        const c = objects[i], id = idOf(i);
        const m = { name: materialName(c), kind: 'other', color: null, sub: null };
        const index = materials.push(m) - 1;
        materialOf.set(i, index);
        if (id === CLASS.multiSub) {
            m.kind = 'multi';
            // sub-materials by slot (reference slot n = sub n − 1), empty slots kept as -1: the parameter block's material
            // list (param 0) can be longer than the filled slots (a Multi/Sub with 10 entries of which 3 are set) – a
            // face's ID picks its slot modulo that count; compacting the filled ones shifted every slot after a gap
            const slots = [...refs(i)].filter(([s, x]) => s > 0 && classOf(x)?.superId === 0xc00);
            const count = Math.max(tabCount(ref(i, 0), 0), ...slots.map(([s]) => s));
            m.sub = new Array(count).fill(-1);
            for (const [s, x] of slots) m.sub[s - 1] = material(x);
        } else if (id === CLASS.physical) {
            // Physical Material parameter ids (order of its parameter block)
            const pb = ref(i, 0), P = paramBlock(pb);
            m.kind = 'physical';
            m.color = pColor(P, 0x02);
            m.baseWeight = pFloat(P, 0x01, 1);
            // reflections: 0x03 reflectivity (weight), 0x0a colour; 0x0c 1 = Fresnel from the IOR, 0 = own curve from
            // 0x0d (facing) to 0x0e (grazing)
            m.reflectivity = pFloat(P, 0x03, 1);
            m.reflColor = pColor(P, 0x0a);
            m.fresnelIor = pInt(P, 0x0c, 1) !== 0;
            m.facing = pFloat(P, 0x0d, 0.04);
            m.roughness = pFloat(P, 0x04, 0);
            m.roughnessInverted = pInt(P, 0x05, 0) !== 0;
            m.metalness = pFloat(P, 0x06, 0);
            m.transparency = pFloat(P, 0x1e, 0);
            m.transColor = pColor(P, 0x1f);
            m.ior = pFloat(P, 0x21, 1.52);
            m.emission = pFloat(P, 0x32, 0);
            m.emitColor = pColor(P, 0x33);
            m.coating = pFloat(P, 0x3c, 0);
            m.coatRoughness = pFloat(P, 0x3e, 0);
            const map = pid => { const p = P.get(pid); return p?.slot != null ? texture(ref(pb, p.slot)) : -1; };
            m.map = map(0x65);
            m.roughnessMap = map(0x68);
            m.bumpMap = map(0x82);
            m.cutoutMap = map(0x85);
            // bump slot: on 0xb4, amount 0xe6 (0xe7 coating bump, 0xe8 displacement – order of the map slots 0x82–0x84)
            const bump = P.get(0x82);
            if (pInt(P, 0xb4, 1) && pFloat(P, 0xe6, 0.3) !== 0 && bump?.slot != null) m.edges = edgeRounding(ref(pb, bump.slot), pFloat(P, 0xe6, 0.3));
        } else if (id === CLASS.pluginMtl) {
            // a render plugin's material: parameter blocks 2 in its references (merged, the first wins) – 0x01 diffuse,
            // 0x02 reflection, 0x03 reflection glossiness, 0x08 Fresnel reflections, 0x3f reflection IOR (0x41 locked to
            // the refraction IOR 0x09), 0x05 refraction, 0x06 refraction glossiness, 0x17 / 0x18 fog colour / multiplier,
            // 0x19 translucency (0x25 its colour); its maps as own references from slot 7 (diffuse, reflection,
            // refraction, bump, reflection glossiness, …) with "on" 0x96 + n and amount (%) 0xc8 + n – ids decoded from
            // a material library of the plugin (notes/material-library.md)
            m.kind = 'plugin';
            const P = new Map();
            for (const [, x] of [...refs(i)].sort((a, b) => a[0] - b[0])) {
                if (classOf(x)?.superId !== 0x82) continue;   // parameter block 2
                for (const [k, v] of paramBlock(x)) if (!P.has(k)) P.set(k, v);
            }
            const on = n => pInt(P, 0x96 + n, 1) !== 0 && ref(i, 7 + n) >= 0;
            m.color = pColor(P, 0x01);
            m.plugin = {
                reflection: pColor(P, 0x02) || [0, 0, 0], glossiness: pFloat(P, 0x03, 1), fresnel: pInt(P, 0x08, 1) !== 0,
                ior: pInt(P, 0x41, 1) ? pFloat(P, 0x09, 1.6) : pFloat(P, 0x3f, 1.6),
                refraction: pColor(P, 0x05) || [0, 0, 0], refractionGlossiness: pFloat(P, 0x06, 1), refractionIor: pFloat(P, 0x09, 1.6),
                fog: pColor(P, 0x17), fogMultiplier: pFloat(P, 0x18, 1), translucency: pInt(P, 0x19, 0), translucencyColor: pColor(P, 0x25),
                glossinessMap: on(4),   // a picture for the glossiness (its values are not known here)
            };
            m.map = on(0) ? texture(ref(i, 7)) : -1;
            m.bumpMap = on(3) ? texture(ref(i, 10)) : -1;
            m.cutoutMap = on(12) ? texture(ref(i, 19)) : -1;   // opacity (map 12)
            if (on(3) && pFloat(P, 0xc8 + 3, 30) !== 0) m.edges = edgeRounding(ref(i, 10), pFloat(P, 0xc8 + 3, 30) / 100);
        } else if (id === CLASS.standard) {
            // Standard: its shader (slot 2 – Blinn, Phong …) holds the colours in parameter block 2 (slot 0): 0x01 diffuse,
            // 0x09 specular level, 0x0a glossiness (fractions); maps in the Texmaps object (slot 1) – with any map the
            // preview colour (it shows them)
            m.kind = 'standard';
            const P = paramBlock(ref(ref(i, 2), 0));
            const mapped = [...refs(ref(i, 1))].some(([, x]) => classOf(x)?.superId === 0xc10);
            m.color = mapped ? null : pColor(P, 0x01);
            m.specularLevel = pFloat(P, 0x09, 0);
            m.glossiness = pFloat(P, 0x0a, 0.1);
            // Texmaps: map of slot k in reference 2k + 1 (2k: its amount controller), 0x5003 = bit mask of the maps that
            // are on, 0x5100 + k = amount (fraction; only stored when not the default) – bump = slot 8
            const tm = ref(i, 1), tc = objects[tm], mask = tc && sc.child(tc, 0x5003), amount = tc && sc.child(tc, 0x5108);
            if (tm >= 0 && (!mask || sc.u32(mask) & 0x100) && !(amount && sc.f32(amount) === 0)) m.edges = edgeRounding(ref(tm, 17), amount ? sc.f32(amount) : 0.3);
        } else if (id === CLASS.matteShadow) {
            // Matte/Shadow (a floor for compositing): parameter block 2 in slot 0 – 0 opaque alpha, 3 receive shadows,
            // 4 affect alpha (the shadows go into the alpha channel), 5 shadow brightness, 6 shadow colour (order of the
            // material's rollout; the test files: 1, 1, 1, 0, black)
            const P = paramBlock(ref(i, 0));
            m.kind = 'matte';
            m.matte = { opaqueAlpha: pInt(P, 0, 0) !== 0, receiveShadows: pInt(P, 3, 1) !== 0, affectAlpha: pInt(P, 4, 0) !== 0,
                shadowBrightness: pFloat(P, 5, 0), shadowColor: pColor(P, 6) || [0, 0, 0] };
        }
        m.preview = swatch(c);   // colour of MAX' material preview (shows the look with its maps)
        if (!m.color && m.preview) { m.color = m.preview; m.previewColor = true; }   // other materials, Standard with maps (sRGB)
        return index;
    };

    // --- objects: base object behind modifier stacks ---
    const geometries = [], geometryOf = new Map();   // object → { g, skip: [modifier/class names] }
    // mods: top first, each with its context in the derived object (0x2500: 0x2510 TM, 0x2511 box, 0x2512 local data)
    const baseObject = i => {
        const mods = [];
        for (let guard = 0; objects[i]?.id === DERIVED && guard < 64; guard++) {
            let next = -1;
            const contexts = sc.children(objects[i]).filter(k => k.id === 0x2500);
            let m = 0;
            for (const [, x] of [...refs(i)].sort((a, b) => a[0] - b[0])) {
                const k = classOf(x);
                if (objects[x]?.id === DERIVED || (k && (k.superId === SUPER.geometry || k.superId === SUPER.shape))) next = x;
                else if (k?.superId === SUPER.modifier) mods.push({ x, ctx: context(contexts[m++]) });
            }
            if (next < 0) break;
            i = next;
        }
        return { base: i, mods };
    };
    const context = c => {
        if (!c) return { tm: null, box: null, local: null };
        const t = sc.child(c, 0x2510), b = sc.child(c, 0x2511);
        return { tm: t && sc.size(t) >= 48 ? sc.floats(t, 12) : null, box: b && sc.size(b) >= 24 ? sc.floats(b, 6) : null, local: sc.child(c, 0x2512) };
    };
    // modifier switched off in the stack: its name block (0x39bf: 0x0100 name) holds an empty 0x0110 – seen only on two
    // modifiers of a demo scene that make no sense switched on (one spherical Displace instance on a ball and on a box
    // base, a render plugin's displacement without a texture); 0x0120 sat on an Unwrap UVW named "Render_UVW" (off in
    // the viewport, assumed – applied: we render)
    const modifierOff = x => !!sc.child(sc.child(objects[x], 0x39bf), 0x0110);
    // evaluable modifier → { type, name, params } (max-modifiers.js), else null
    const modifier = (x, ctx = {}) => {
        const id = idOf(x), name = classOf(x)?.name || '?';
        // gizmo of deformers: slot 0 gizmo transform, slot 1 centre (Bend, Noise); FFD: slot 0 lattice transform
        const gizmo = () => gizmoSpace(ctx.tm, idOf(ref(x, 1)) === CLASS.positionXYZ ? position(ref(x, 1)) : [0, 0, 0], ref(x, 0) >= 0 ? transformOf(ref(x, 0)) : null);
        if (id === CLASS.bend) {
            const P = paramBlock(ref(x, 2));   // 0 angle (degrees), 1 direction, 2 axis, 3 limit
            return { type: 'bend', name, angle: pFloat(P, 0, 0), direction: pFloat(P, 1, 0), axis: pInt(P, 2, 2), box: ctx.box, space: gizmo(), approx: pInt(P, 3, 0) !== 0 };
        }
        if (id === CLASS.ffd4) {
            const c = objects[x], base = sc.child(c, 0x0200), off = sc.child(c, 0x0400);
            if (!base || sc.size(base) !== 64 * 12) return null;
            return { type: 'ffd', name, dim: 4, base: sc.floats(base, 192), offsets: off && sc.size(off) === 64 * 12 ? sc.floats(off, 192) : null, box: ctx.box, space: gizmo() };
        }
        if (id === CLASS.normal) {
            // Normal: parameter block 1 in slot 0 – 0 unify, 1 flip
            const P = paramBlock1(ref(x, 0));
            return { type: 'normal', name, unify: !!P.get(0), flip: !!P.get(1) };
        }
        if (id === CLASS.tessellate) {
            // parameter block 1 in slot 0: 0 type (0 edge, 1 face centre), 1 tension, 2 iterations, 3 face type (0
            // triangles, 1 polygons) – the order of its rollout; the studio test files: 0, 0, 1 or 2, 0 (types and tension
            // 0 either way)
            const P = paramBlock1(ref(x, 0));
            return { type: 'tessellate', name, faceCentre: P.get(0) === 1, iterations: P.get(2) ?? 1, approx: Math.abs(P.get(1) ?? 0) > 1e-6 || P.get(3) === 1 };
        }
        if (BY_NAME[name]) return { ...BY_NAME[name], name };
        if (id === CLASS.unwrap) {
            // local data: 0x0860 UV points (u32 count, 24 bytes each: u, v, w, …), 0x0870 faces (u32 count; each u32 degree,
            // degree × UV index, 2 × u32, u32 flags, degree × point index), 0x0330 the points it received (u32 count, xyz)
            // – checked at both Unwrap UVW of a demo scene (735 / 47 040 quads, the bytes add up exactly)
            const L = ctx.local, tv = sc.child(L, 0x0860), fc = sc.child(L, 0x0870), pts = sc.child(L, 0x0330);
            const ok = tv && fc && pts && sc.size(tv) >= 4 && sc.size(fc) >= 4 && sc.size(pts) >= 4
                && sc.size(tv) === 4 + sc.u32(tv) * 24 && sc.size(pts) === 4 + sc.u32(pts) * 12;
            return ok ? { type: 'unwrap', name, tv, fc, pts } : { type: 'none', name };
        }
        if (id === CLASS.turboSmooth) {
            // parameter block 2: 0 iterations, 1 render iterations on, 2 render iterations (we render: those win)
            const P = paramBlock(ref(x, 0));
            return { type: 'turbosmooth', name, iterations: pInt(P, 1, 0) ? pInt(P, 2, 1) : pInt(P, 0, 1) };
        }
        if (id === CLASS.meshSmooth) {
            // parameter block 2: 9 method (2 NURMS – Catmull–Clark as TurboSmooth; 0 classic, 1 quad output → approximated),
            // 2 smoothness (< 1 keeps sharp corners → approximated), 3 iterations, 0x0d render iterations on, 0x0e render
            // iterations – checked: render iterations 3 on 735 quads = the 47 040 faces an Unwrap UVW above stored
            const P = paramBlock(ref(x, 0));
            const iterations = pInt(P, 0x0d, 0) ? pInt(P, 0x0e, 1) : pInt(P, 0x03, 1);
            return { type: 'turbosmooth', name, iterations, approx: pInt(P, 0x09, 2) !== 2 || pFloat(P, 0x02, 1) < 0.999 };
        }
        if (id === CLASS.noise) {
            const P = paramBlock1(ref(x, 2));   // 0 seed, 1 scale, 2 fractal, 3 roughness, 4 iterations, 8 strength (point3)
            const st = P.get(8);
            return { type: 'noise', name, seed: P.get(0) ?? 0, scale: P.get(1) ?? 100, fractal: !!P.get(2), roughness: P.get(3) ?? 0, iterations: P.get(4) ?? 6,
                strength: Array.isArray(st) ? st : [0, 0, 0], space: gizmo(), approx: true };   // MAX' noise function differs
        }
        if (id === CLASS.editPoly) {
            // recorded operations (local data): 0x0230 operation, then its data – 53 move: 0x0238 { 0x12c4 delta per
            // vertex }; 13 delete faces: 0x0234 { 0x0600 { 0x0400 { 0x2700 face selection } } } (checked: 1472 of 2207 faces
            // → the 735 an Unwrap UVW above stored). Other operations on faces that a delete step removes anyway do not
            // matter (11 with values 0x0410 – meaning unknown); anything else → not rebuilt. Stored newest first.
            const steps = [];
            const selection = k => {
                const b = sc.child(sc.child(sc.child(k, 0x0600), 0x0400), 0x2700);
                if (!b || sc.size(b) < 4) return null;
                const n = sc.u32(b), words = Math.ceil(n / 32);
                return sc.size(b) >= 4 + words * 4 ? { n, words: Uint32Array.from({ length: words }, (_, w) => sc.u32(b, 1 + w)) } : null;
            };
            // each operation with its data chunks (up to the next 0x0230)
            const ops = [];
            for (const k of sc.children(ctx.local)) {
                if (k.id === 0x0230 && sc.size(k) >= 4) ops.push({ op: sc.u32(k), data: new Map() });
                else if (ops.length && (k.id === 0x0234 || k.id === 0x0238)) ops[ops.length - 1].data.set(k.id, k);
            }
            for (const { op, data } of ops) {
                if (op === 53) {
                    const d = sc.child(data.get(0x0238), 0x12c4);
                    if (!d) return null;
                    steps.push({ op: 'move', delta: Float32Array.from(sc.floats(d, sc.size(d) / 4)) });
                } else {
                    const faces = data.has(0x0234) ? selection(data.get(0x0234)) : null;
                    if (!faces) return null;
                    steps.push({ op: op === 13 ? 'delete' : 'other', faces });
                }
            }
            steps.reverse();
            // other face operations: only when every one of their faces is deleted afterwards
            for (let k = 0; k < steps.length; k++) {
                if (steps[k].op !== 'other') continue;
                const del = steps.slice(k + 1).find(t => t.op === 'delete' && t.faces.n === steps[k].faces.n);
                if (!del || steps[k].faces.words.some((w, i) => (w & ~del.faces.words[i]) !== 0)) return null;
            }
            return { type: 'editpoly', name, steps: steps.filter(t => t.op !== 'other') };
        }
        if (id === CLASS.extrude) {
            // parameter block 1: 0 amount, 1 segments, 2 cap start, 3 cap end
            const P = paramBlock1(ref(x, 0));
            return { type: 'extrude', name, amount: P.get(0) ?? 0, segments: P.get(1) ?? 1, capStart: (P.get(2) ?? 1) !== 0, capEnd: (P.get(3) ?? 1) !== 0 };
        }
        if (id === CLASS.shell) {
            // parameter block 2: 0 inner amount, 1 outer amount
            const P = paramBlock(ref(x, 0));
            return { type: 'shell', name, inner: pFloat(P, 0, 0), outer: pFloat(P, 1, 0) };
        }
        return null;
    };
    // primitive parameters (parameter block 2 in slot 0); null when an option changes the shape in a way we do not rebuild
    const primitiveParams = (i, kind) => {
        const P = paramBlock(ref(i, 0)), f = (id, d = 0) => pFloat(P, id, d), n = (id, d = 0) => pInt(P, id, d);
        switch (kind) {
            case 'sphere': return f(3) > 1e-4 || n(7) ? null : { kind, radius: f(0), segments: n(1, 32), smooth: n(2, 1) !== 0 };
            case 'geosphere': return n(3) ? null : { kind, radius: f(0), segments: n(1, 4), type: n(2, 2), smooth: n(4, 1) !== 0, baseToPivot: n(5) !== 0 };
            case 'cylinder': return n(6) ? null : { kind, radius: f(0), height: f(1), heightSegments: n(2, 1), capSegments: n(3, 1), sides: n(4, 18), smooth: n(5, 1) !== 0 };
            case 'cone': return n(7) ? null : { kind, r1: f(0), r2: f(1), height: f(2), heightSegments: n(3, 1), capSegments: n(4, 1), sides: n(5, 24), smooth: n(6, 1) !== 0 };
            case 'torus': return n(7) ? null : { kind, r1: f(0), r2: f(1), rotation: f(2), twist: f(3), segments: n(4, 24), sides: n(5, 12), smooth: n(6, 2) !== 0 };
            case 'pyramid': return { kind, width: f(0), depth: f(1), height: f(2) };
            case 'box': return { kind, length: f(0), width: f(1), height: f(2) };
            default: return null;
        }
    };
    // render thickness of a shape (parameter block 1 in slot 0): 6 enabled in renderer, 0 thickness, 1 sides,
    // 2 angle, 15 rectangular, 12 length, 13 width, 14 angle; null when not rendered
    const shapeRender = i => {
        const P = paramBlock1(ref(i, 0));
        if (!P.get(6) || !(P.get(0) > 0 || P.get(15))) return null;
        return P.get(15) ? { rect: { length: P.get(12) ?? 2, width: P.get(13) ?? 6, angle: P.get(14) ?? 0 } } : { thickness: P.get(0), sides: P.get(1) ?? 12, angle: P.get(2) ?? 0 };
    };
    // Text: slot 1 size, kerning (parameter block 1); slot 2: 1 alignment
    const textParams = i => {
        const a = paramBlock1(ref(i, 1)), b = paramBlock1(ref(i, 2));
        return { size: a.get(0) ?? 100, kerning: a.get(1) ?? 0, align: b.get(1) ?? 1 };
    };
    const geometry = i => {
        if (!geometryOf.has(i)) {
            const { base, mods } = baseObject(i);
            const k = classOf(base);
            // modifiers bottom → top; harmless ones dropped, evaluable ones with their parameters
            const stack = [], bad = [];
            for (const { x, ctx } of [...mods].reverse()) {
                const id = idOf(x);
                if (HARMLESS_MODIFIERS.has(id) || modifierOff(x)) continue;
                const op = modifier(x, ctx);
                if (op) stack.push(op); else bad.push(classOf(x)?.name || '?');
            }
            const isShape = k?.superId === SUPER.shape;
            const text = isShape && k.id === CLASS.text ? textParams(base) : null;
            const render = isShape ? shapeRender(base) : null;
            const mesh = GEOMETRY.has(k?.id);
            const prim = PRIMITIVES.has(k?.id) ? primitiveParams(base, PRIMITIVES.get(k.id)) : null;
            let g = -1, skip = null;
            const approx = stack.filter(o => o.approx).map(o => o.name);
            if (bad.length) skip = { modifiers: [...new Set(bad)] };   // the stack changes the geometry in a way we cannot rebuild
            else if (prim && !stack.some(o => o.type === 'extrude')) g = geometries.push({ object: base, primitive: prim, stack, approx }) - 1;
            else if (PRIMITIVES.has(k?.id)) skip = { object: k.name || '?' };   // options we do not rebuild (hemisphere, slice)
            else if (isShape) {
                // a spline renders through Extrude (first in the stack) or its render thickness ("Enable in Renderer");
                // otherwise nothing (as in MAX)
                const extruded = stack[0]?.type === 'extrude';
                if ((extruded || render) && !stack.slice(extruded ? 1 : 0).some(o => o.type === 'extrude')) {
                    if (readShape(sc, objects[base], text)) g = geometries.push({ object: base, shape: true, text, render: extruded ? null : render, stack, approx }) - 1;
                    else skip = { object: k.name || '?' };   // primitive shapes (Circle, Rectangle …): parameters only
                }
            } else if (mesh && !stack.some(o => o.type === 'extrude')) {
                g = geometries.push({ object: base, poly: k.id === CLASS.editablePoly, stack, approx }) - 1;
            } else if (mesh) skip = { modifiers: stack.map(o => o.name) };
            else if (k?.superId === SUPER.geometry && !NOT_RENDERED.has(k.id)) skip = { object: k.name || '?' };   // primitives, proxies …
            geometryOf.set(i, { g, skip });
        }
        const { g, skip } = geometryOf.get(i);
        if (g >= 0) for (const a of new Set(geometries[g].approx || [])) count(unsupported.approx, a);
        if (skip) {
            unsupported.nodes++;
            for (const m of skip.modifiers || []) count(unsupported.modifiers, m);
            if (skip.object) count(unsupported.objects, skip.object);
        }
        return g;
    };

    // --- cameras ---
    // free / target camera: parameter block 1 in slot 0 (0 field of view in radians, 1 target distance, 8 its axis:
    // 0 horizontal, 1 vertical, 2 diagonal); physical camera: parameter block 2 (0x14 field of view in degrees –
    // horizontal, with lens breathing at the focus as MAX shows it; 0x04 film width mm, 0x05 focal length mm, 0x08 target
    // distance); a render plugin's physical camera: parameter block 2 (0 film width mm, 1 focal length mm, 3 zoom factor,
    // 5 target distance, 6 focus distance, 7 "specify focus") – horizontal field of view over the image distance at the
    // focus (lens breathing; checked against a render of the plugin: picture congruent, without breathing 12 % off).
    // Others: 45° horizontal.
    const cameraOf = obj => {
        const id = idOf(obj);
        if (id === CLASS.freeCamera || id === CLASS.targetCamera) {
            const P = paramBlock1(ref(obj, 0));
            return { fov: P.get(0) ?? Math.PI / 4, fovAxis: ['h', 'v', 'd'][P.get(8) ?? 0] || 'h', distance: P.get(1) ?? 0 };
        }
        if (id === CLASS.physicalCamera) {
            const P = paramBlock(ref(obj, 0));
            const film = pFloat(P, 0x04, 36), focal = pFloat(P, 0x05, 40), fov = pFloat(P, 0x14, 0);
            return { fov: fov > 0 ? fov * Math.PI / 180 : 2 * Math.atan(film / 2 / focal), fovAxis: 'h', distance: pFloat(P, 0x08, 0) };
        }
        if (id === CLASS.pluginCamera) {
            const P = paramBlock(ref(obj, 0));
            const film = pFloat(P, 0x00, 36), focal = pFloat(P, 0x01, 40), zoom = pFloat(P, 0x03, 1), target = pFloat(P, 0x05, 0);
            const focus = (pInt(P, 0x07, 0) ? pFloat(P, 0x06, 0) : target) * unitMm;
            const image = focus > focal ? focal * focus / (focus - focal) : focal;   // lens breathing: image distance
            return { fov: 2 * Math.atan(film / 2 / (image * (zoom > 0 ? zoom : 1))), fovAxis: 'h', distance: target };
        }
        return { fov: Math.PI / 4, fovAxis: 'h', distance: 0 };
    };

    // --- lights (checked against MAX 2026's own values, notes/mesh-import.md "Lights") ---
    // all shine along local −Z; target lights aim with a Look At controller like target cameras. Colours as stored (0–1).
    // Skylight, sun / daylight systems, the plugin's dome and mesh lights and unknown classes → null (left out silently).
    const leafU16 = (c, id, d) => { const k = sc.child(c, id); return k && sc.size(k) >= 2 ? sc.dv.getUint16(k.start, true) : d; };
    // old parameter block value, or the value of its controller when animated (slot = parameter index)
    const p1 = (pb, P, k, d) => {
        if (P.has(k)) return P.get(k);
        const x = ref(pb, k);
        if (x < 0) return d;
        const v = valueChunk(x, 0x2501) || valueChunk(x, 0x2503);
        return !v ? d : sc.size(v) >= 12 ? sc.floats(v, 3) : sc.size(v) >= 4 ? sc.f32(v) : d;
    };
    const lightOf = obj => {
        const id = idOf(obj), c = objects[obj];
        // standard lights: object chunks 0x2580 on (u16), 0x25d0 decay (absent/0 none, 1 inverse, 2 inverse square),
        // 0x2573 cone (1 circle, 0 rectangle; spots and directionals); parameter block 1 in slot 0 – Omni: 0 colour,
        // 1 multiplier, 8 decay start; spot / directional: 0 colour, 1 multiplier, 4 hotspot, 5 falloff (full cone in
        // degrees; directionals: beam diameters), 6 aspect, 11 decay start
        const standard = STANDARD_LIGHTS.get(id);
        if (standard) {
            const pb = ref(obj, 0), P = paramBlock1(pb);
            const omni = standard === 'omni';
            const num = (k, d) => { const v = p1(pb, P, k, d); return typeof v === 'number' ? v : d; };
            const color = p1(pb, P, 0, null);
            return {
                type: standard, on: leafU16(c, 0x2580, 1) !== 0, color: Array.isArray(color) ? color : [1, 1, 1], multiplier: num(1, 1),
                decay: leafU16(c, 0x25d0, 0), decayStart: num(omni ? 8 : 11, 0),
                hotspot: omni ? null : num(4, 43), falloff: omni ? null : num(5, 45), rectangle: !omni && leafU16(c, 0x2573, 1) === 0, aspect: omni ? null : num(6, 1),
            };
        }
        // photometric: parameter block 2 in slot 0 – 1 distribution (0 uniform spherical, 1 spotlight, 2 uniform diffuse,
        // 3 photometric web), 2 on, 5 filter colour, 6 intensity in candela (whatever unit the panel shows: 0x0e 0 lm,
        // 1 cd, 2 lux at distance 0x0d – both renderers light by the candela value), 8 kelvin, 0x0a use kelvin,
        // 0x12 use dimmer, 0x13 dimmer %; slot 2: 0 hotspot (beam), 1 falloff (field) – full angles in degrees; slot 5:
        // 0x0b length, 0x0c width, 0x0d radius (system units); slot 3: web file (0x000f > 0x0002 asset GUID → FileAssetMetaData3)
        const shape = PHOTOMETRIC_LIGHTS.get(id);
        if (shape) {
            const P = paramBlock(ref(obj, 0)), S = paramBlock(ref(obj, 2)), G = paramBlock(ref(obj, 5));
            const distribution = pInt(P, 0x01, 0);
            let web = '';
            const w = ref(obj, 3) >= 0 ? sc.child(sc.child(objects[ref(obj, 3)], 0x000f), 0x0002) : null;
            if (distribution === 3 && w && sc.size(w) === 16) web = assets.get(hex(sc.b.subarray(w.start, w.end))) || '';
            return {
                type: 'photometric', shape, on: pInt(P, 0x02, 1) !== 0, color: pColor(P, 0x05) || [1, 1, 1], distribution,
                candela: pFloat(P, 0x06, 1500) * (pInt(P, 0x12, 0) ? pFloat(P, 0x13, 100) / 100 : 1),
                kelvin: pInt(P, 0x0a, 0) ? pFloat(P, 0x08, 6500) : null,
                hotspot: pFloat(S, 0x00, 30), falloff: pFloat(S, 0x01, 60),
                length: pFloat(G, 0x0b, 0), width: pFloat(G, 0x0c, 0), radius: pFloat(G, 0x0d, 0), web,
            };
        }
        // render plugin area light: parameter block 2 in slot 0 – 0 on, 1 type (0 plane, 1 dome, 2 sphere, 3 mesh,
        // 4 disc), 2 / 3 half length / width (plane, along local X / Y – the rectangle the plugin keeps for the viewport
        // in slot 2 has these corners), 7 colour, 8 multiplier; assumed from the files (no plugin to check against):
        // 2 radius (sphere, disc), 0x0c units (0 default "image", 1 lm, 2 lm/m²/sr, 3 W, 4 W/m²/sr), 0x27 colour mode
        // (1 temperature) with 0x26 kelvin
        if (id === CLASS.pluginLight) {
            const P = paramBlock(ref(obj, 0));
            const type = ['plane', null, 'sphere', null, 'disc'][pInt(P, 0x01, 0)];
            if (!type) return null;   // dome (environment), mesh
            return {
                type: 'area', shape: type, on: pInt(P, 0x00, 1) !== 0, color: pColor(P, 0x07) || [1, 1, 1], multiplier: pFloat(P, 0x08, 1),
                units: pInt(P, 0x0c, 0), kelvin: pInt(P, 0x27, 0) === 1 ? pFloat(P, 0x26, 6500) : null,
                halfLength: pFloat(P, 0x02, 0), halfWidth: pFloat(P, 0x03, 0),
            };
        }
        return null;
    };
    // render output size (render settings: 0x0110 > 0x2000 > 0x0190 width, 0x0200 height, 0x0210 pixel aspect) → aspect;
    // 0x0110 / 0x0120 there: start / end of the frames to render (ticks)
    let renderAspect = null, renderRange = null;
    objects.forEach((c, i) => {
        if (renderAspect || idOf(i) !== CLASS.renderSettings) return;
        const out = sc.child(sc.child(c, 0x0110), 0x2000);
        const w = sc.child(out, 0x0190), h = sc.child(out, 0x0200), pa = sc.child(out, 0x0210);
        if (w && h && sc.size(w) >= 4 && sc.size(h) >= 4 && sc.u32(h) > 0) renderAspect = sc.u32(w) / sc.u32(h) * (pa && sc.size(pa) >= 4 && sc.f32(pa) > 0 ? sc.f32(pa) : 1);
        const t0 = sc.child(out, 0x0110), t1 = sc.child(out, 0x0120);
        if (t0 && t1 && sc.size(t0) >= 4 && sc.size(t1) >= 4) renderRange = [sc.i32(t0), sc.i32(t1)];
    });
    // studio of the file (render settings, class ee448b23 – "RenderEnvironment"): slot 0 the renderer, 5 the environment
    // map, 6 the background colour (Bezier Color); the environment map's Output (Bitmap slot 2, old parameter block: 0 output
    // amount, 2 RGB level) scales it. The render plugin (its class of the test files) keeps its settings in parameter blocks 2
    // named by their block id (chunk 0x0009, byte 4): block 7 environment overrides – 0x3c GI on, 0x3d colour, 0x3e
    // multiplier, 0x3f map, 0x40 map on; 0x8f / 0x90 / 0x91 / 0x92 / 0x93 the same for reflections, 0xf9 … 0xfd for
    // refractions; block 9 colour mapping – 0x52 type (0 linear multiply), 0x6d dark / 0x6e bright multiplier, 0x109
    // gamma. Identical in all studio test files; the ids are read from the plugin's rollout order, not confirmed by
    // changing them.
    let studio = null;
    const outputAmount = x => {
        const out = [...refs(x).values()].find(y => idOf(y) === CLASS.output);
        const P = out != null ? paramBlock1(ref(out, 0)) : new Map();
        const v = (P.get(0) ?? 1) * (P.get(2) ?? 1);
        return Number.isFinite(v) && v > 0 ? v : 1;
    };
    const envMap = x => {
        const t = texture(x);
        return t >= 0 ? { texture: t, amount: outputAmount(x) } : null;
    };
    objects.forEach((c, i) => {
        if (studio || idOf(i) !== CLASS.renderSettings) return;
        const bg = ref(i, 6), env = ref(i, 5);
        const v = bg >= 0 ? valueChunk(bg, 0x2501) : null;
        studio = { environment: env >= 0 ? envMap(env) : null, background: v && sc.size(v) >= 12 ? sc.floats(v, 3) : [0, 0, 0], overrides: null, colorMapping: null };
        const r = ref(i, 0);
        if (r < 0 || idOf(r) !== CLASS.pluginRenderer) return;
        const block = id => {
            for (const [, x] of refs(r)) {
                const h = classOf(x)?.superId === 0x82 ? sc.child(objects[x], 0x0009) : null;
                if (h && sc.size(h) > 4 && sc.b[h.start + 4] === id) return x;
            }
            return -1;
        };
        const e = block(7);
        if (e >= 0) {
            const P = paramBlock(e);
            const override = (id, map) => {
                if (!pInt(P, id, 0)) return null;
                const m = P.get(map)?.slot != null && pInt(P, map + 1, 1) ? ref(e, P.get(map).slot) : -1;
                return { color: pColor(P, id + 1) || [0, 0, 0], multiplier: pFloat(P, id + 2, 1), map: m >= 0 ? envMap(m) : null };
            };
            studio.overrides = { gi: override(0x3c, 0x3f), reflection: override(0x8f, 0x92), refraction: override(0xf9, 0xfc) };
        }
        const cm = block(9);
        if (cm >= 0) {
            const P = paramBlock(cm);
            studio.colorMapping = { type: pInt(P, 0x52, 0), dark: pFloat(P, 0x6d, 1), bright: pFloat(P, 0x6e, 1), gamma: pFloat(P, 0x109, 2.2) };
        }
    });
    // layers (Layer Manager's Base Layer objects, a node's reference slot 6): 0x1020 flags – 0x100000 hidden (a layer
    // switched off in a test file: its objects, in view, are missing from the reference render; all other layers 0)
    const hiddenLayer = x => {
        if (x < 0 || idOf(x) !== CLASS.layer) return false;
        const f = sc.child(objects[x], 0x1020);
        return !!f && sc.size(f) >= 4 && (sc.u32(f) & 0x100000) !== 0;
    };

    // --- nodes ---
    const nodes = [], nodeOf = new Map();
    objects.forEach((c, i) => {
        if (idOf(i) !== CLASS.node) return;
        const parentChunk = sc.child(c, 0x0960);
        const offPos = sc.child(c, 0x096a), offRot = sc.child(c, 0x096b), offScale = sc.child(c, 0x096c), wire = sc.child(c, 0x0974);
        const obj = ref(i, 1);
        const kind = classOf(obj)?.superId;
        const g = kind === SUPER.light || kind === SUPER.camera || kind === SUPER.helper ? -1 : (obj >= 0 ? geometry(obj) : -1);
        const node = {
            name: sc.text(sc.child(c, 0x0962)),
            parentObject: parentChunk ? sc.i32(parentChunk) : -1,
            transform: transform(ref(i, 0), g >= 0 || kind === SUPER.helper),   // helpers: parents of shown parts
            offset: {
                position: offPos && sc.size(offPos) >= 12 ? sc.floats(offPos, 3) : [0, 0, 0],
                quat: offRot && sc.size(offRot) >= 16 ? (([x, y, z, w]) => [-x, -y, -z, w])(sc.floats(offRot, 4)) : [0, 0, 0, 1],
                scale: offScale && sc.size(offScale) >= 12 ? sc.floats(offScale, 3) : [1, 1, 1],
                scaleAxis: offScale && sc.size(offScale) >= 28 ? (([x, y, z, w]) => [-x, -y, -z, w])(sc.floats(offScale, 4, 12)) : [0, 0, 0, 1],
            },
            geometry: g,
            camera: kind === SUPER.camera ? cameraOf(obj) : null,
            light: kind === SUPER.light ? lightOf(obj) : null,
            ...(idOf(obj) === CLASS.pluginPlane ? { plane: true } : {}),   // the render plugin's infinite plane (floor)
            material: material(ref(i, 3)),
            hidden: hiddenLayer(ref(i, 6)),
            wireColor: wire && sc.size(wire) >= 3 ? [sc.b[wire.start], sc.b[wire.start + 1], sc.b[wire.start + 2]].map(v => v / 255) : null,
        };
        nodeOf.set(i, nodes.push(node) - 1);
    });
    // parents: index into nodes (the scene's root node is no Node object → top level)
    for (const n of nodes) { n.parent = nodeOf.get(n.parentObject) ?? -1; delete n.parentObject; }
    // order: parents before children
    const order = [], seen = new Set();
    const visit = k => { if (seen.has(k)) return; seen.add(k); if (nodes[k].parent >= 0) visit(nodes[k].parent); order.push(k); };
    nodes.forEach((_, k) => visit(k));
    const remap = new Map(order.map((k, j) => [k, j]));
    const sorted = order.map(k => ({ ...nodes[k], parent: nodes[k].parent >= 0 ? remap.get(nodes[k].parent) : -1 }));
    // look-at targets: object index → node index
    for (const n of sorted) {
        const look = n.transform.lookAt;
        if (look) n.transform = { ...n.transform, lookAt: { ...look, target: nodeOf.has(look.target) ? remap.get(nodeOf.get(look.target)) : -1 } };
    }

    // material library: its materials = material objects no other material refers to (sub-materials stay inside)
    let library = null;
    if (isLibrary) {
        const isMtl = i => classOf(i)?.superId === 0xc00;
        const inner = new Set();
        objects.forEach((c, i) => { if (isMtl(i)) for (const [, x] of refs(i)) if (isMtl(x)) inner.add(x); });
        library = [];
        objects.forEach((c, i) => { if (isMtl(i) && !inner.has(i)) library.push({ object: i, material: material(i) }); });
        objects.forEach((c, i) => texture(i));   // every Bitmap's file (tools read the library's map trees)
    }
    const plain = map => [...map].map(([name, n]) => ({ name, count: n }));
    return {
        unitMm, renderAspect, studio, nodes: sorted, materials, textures, geometries, library, animation: timeBase(keyTicks, renderRange),
        unsupported: { nodes: unsupported.nodes, modifiers: plain(unsupported.modifiers), objects: plain(unsupported.objects), controllers: plain(unsupported.controllers), approx: plain(unsupported.approx) },
        chunks: sc, objects,   // for buildMaxGeometry (not transferable – stays in the worker)
    };
}

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

// --- animation ---

export const TICKS_PER_SECOND = 4800;   // MAX' time unit (the Scene object's 0x8510 holds 4800 in every test file)
/**
 * Time base of the keys: { ticks (sorted key times), range (render start / end, ticks), ticksPerFrame, fps } or null without
 * keys. The frame rate is not located in the file yet – taken from the key times: the first of 30, 25, 24, 60, 50 fps
 * whose frame length (ticks) divides every key time and the render range (test files: all on multiples of 160 = 30 fps);
 * none fits → 30 (MAX' default).
 */
function timeBase(keyTicks, range) {
    if (!keyTicks.size) return null;
    const ticks = [...keyTicks].sort((a, b) => a - b);
    const all = [...ticks, ...(range || [])];
    const fps = [30, 25, 24, 60, 50].find(f => all.every(t => t % (TICKS_PER_SECOND / f) === 0)) ?? 30;
    return { ticks, range, fps, ticksPerFrame: TICKS_PER_SECOND / fps };
}

// tangent types of a Bezier key (flags, see floatChannel)
const LINEAR = 1, STEP = 2, CUSTOM = 5, FLAT = 6;
/** Value of a float channel ({ v } or { v, keys } from describeMax) at a time (ticks) */
export function evalChannel(c, tick) {
    const k = c.keys;
    if (!k) return c.v;
    const n = k.t.length;
    if (tick <= k.t[0]) return k.v[0];
    if (tick >= k.t[n - 1]) return k.v[n - 1];
    let j = 0;
    while (j + 2 < n && k.t[j + 1] <= tick) j++;
    const t0 = k.t[j], t1 = k.t[j + 1], dt = t1 - t0, u = (tick - t0) / dt;
    const v0 = k.v[j], v1 = k.v[j + 1];
    if (k.outType[j] === STEP) return v0;
    // slope (per tick) leaving key a / arriving at key b by tangent type: custom = stored, linear = towards the
    // neighbour, flat = 0, smooth / auto / fast / slow = through the neighbours (Catmull–Rom, ends flat – assumed)
    const slope = (a, type, stored, linearTo) => {
        if (type === CUSTOM) return stored;
        if (type === LINEAR) return linearTo;
        if (type === FLAT || a === 0 || a === n - 1) return 0;
        return (k.v[a + 1] - k.v[a - 1]) / (k.t[a + 1] - k.t[a - 1]);
    };
    const lin = (v1 - v0) / dt;
    if (k.outType[j] === LINEAR && k.inType[j + 1] === LINEAR) return v0 + (v1 - v0) * u;
    const len = l => (l > 0 && l < 1 ? l : 1 / 3);
    const p1 = v0 + slope(j, k.outType[j], k.outT[j], lin) * dt * len(k.outL[j]);
    const p2 = v1 - slope(j + 1, k.inType[j + 1], k.inT[j + 1], lin) * dt * len(k.inL[j + 1]);
    const w = 1 - u;
    return w * w * w * v0 + 3 * w * w * u * p1 + 3 * w * u * u * p2 + u * u * u * v1;
}

/**
 * A node's transform (describeMax: position, rotation, scale, scaleAxis, lookAt, anim) at a time (ticks): the animated
 * controllers evaluated, everything else as stored. Rotations stay Euler angles (turns beyond 360° keep their sense).
 */
export function maxTransformAt(tr, tick) {
    const a = tr.anim;
    if (!a) return tr;
    const pos = p => (p.fixed ? p.fixed : p.xyz ? p.xyz.map(c => evalChannel(c, tick))
        : p.list.reduce((s, x) => { const q = pos(x); return [s[0] + q[0], s[1] + q[1], s[2] + q[2]]; }, [0, 0, 0]));
    const rot = r => (r.fixed ? r.fixed : r.euler ? { euler: r.euler.map(c => evalChannel(c, tick)), order: r.order } : { list: r.list.map(rot) });
    const scl = s => {
        if (s.fixed) return s.fixed;
        if (s.xyz) return { scale: s.xyz.map(c => evalChannel(c, tick)), axis: [0, 0, 0, 1] };
        if (s.list) return { scale: s.list.map(scl).reduce((p, q) => [p[0] * q.scale[0], p[1] * q.scale[1], p[2] * q.scale[2]], [1, 1, 1]), axis: [0, 0, 0, 1] };
        const k = s.bezier, n = k.length;
        if (tick <= k[0].t) return { scale: k[0].scale, axis: k[0].axis };
        if (tick >= k[n - 1].t) return { scale: k[n - 1].scale, axis: k[n - 1].axis };
        let j = 0;
        while (j + 2 < n && k[j + 1].t <= tick) j++;
        const u = (tick - k[j].t) / (k[j + 1].t - k[j].t);
        // tangents not read: eased between the keys (flat), linear / step keys as such
        const e = k[j].step ? 0 : k[j].linear ? u : u * u * (3 - 2 * u);
        return { scale: k[j].scale.map((x, q) => x + (k[j + 1].scale[q] - x) * e), axis: k[j].axis };
    };
    const out = { ...tr };
    if (a.position) out.position = pos(a.position);
    if (a.rotation) out.rotation = rot(a.rotation);
    if (a.scale) { const s = scl(a.scale); out.scale = s.scale; out.scaleAxis = s.axis; }
    if (a.roll && tr.lookAt) out.lookAt = { ...tr.lookAt, roll: evalChannel(a.roll, tick) };
    return out;
}

// --- geometry ---

/** Raw faces of an Editable Mesh / Editable Poly: positions, triangles (vertex, uv index, smoothing, material) */
function readFaces(sc, c, poly) {
    const mesh = sc.child(c, 0x08fe);
    if (!mesh) return null;
    const dv = sc.dv;
    let P, tri, tuv = null, sg, mat, uvs = null, normals = null, normalIndex = null, polyList = null;
    if (!poly) {
        const v = sc.child(mesh, 0x0914), f = sc.child(mesh, 0x0912);
        if (!v || !f) return null;
        const nv = sc.u32(v), nf = sc.u32(f);
        if (sc.size(v) < 4 + nv * 12 || sc.size(f) < 4 + nf * 20) throw new Error('MAX: truncated mesh');
        P = new Float32Array(nv * 3);
        for (let i = 0; i < nv * 3; i++) P[i] = dv.getFloat32(v.start + 4 + i * 4, true);
        tri = new Uint32Array(nf * 3); sg = new Uint32Array(nf); mat = new Uint16Array(nf);
        for (let i = 0, o = f.start + 4; i < nf; i++, o += 20) {
            tri[i * 3] = dv.getUint32(o, true); tri[i * 3 + 1] = dv.getUint32(o + 4, true); tri[i * 3 + 2] = dv.getUint32(o + 8, true);
            sg[i] = dv.getUint32(o + 12, true);
            mat[i] = dv.getUint32(o + 16, true) >>> 16;   // flags: edge visibility below, material ID in the upper half
        }
        // UV channel 1: texture vertices + texture faces (same face count)
        const tv = sc.child(mesh, 0x2394), tf = sc.child(mesh, 0x2396);
        if (tv && tf && sc.u32(tf) === nf && sc.size(tf) >= 4 + nf * 12) {
            const nt = sc.u32(tv);
            uvs = new Float32Array(nt * 2);
            for (let i = 0; i < nt; i++) { uvs[i * 2] = dv.getFloat32(tv.start + 4 + i * 12, true); uvs[i * 2 + 1] = dv.getFloat32(tv.start + 8 + i * 12, true); }
            tuv = new Uint32Array(nf * 3);
            for (let i = 0; i < nf * 3; i++) tuv[i] = dv.getUint32(tf.start + 4 + i * 4, true);
        }
        ({ normals, normalIndex } = readNormalSpec(sc, sc.child(mesh, 0x23a0), nf));
    } else {
        const v = sc.child(mesh, 0x0100), f = sc.child(mesh, 0x011a);
        if (!v || !f) return null;
        const nv = sc.u32(v);
        if (sc.size(v) < 4 + nv * 16) throw new Error('MAX: truncated poly');
        P = new Float32Array(nv * 3);
        for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) P[i * 3 + k] = dv.getFloat32(v.start + 8 + i * 16 + k * 4, true);   // flags, x, y, z
        // faces: degree, vertices, u16 flags (1: smoothing group, 8: material ID, 0x10: one more u32, 0x20: diagonals)
        const nf = sc.u32(f);
        const polys = [];
        let o = f.start + 4;
        for (let i = 0; i < nf; i++) {
            const d = dv.getUint32(o, true); o += 4;
            if (d < 3 || o + d * 4 > f.end) throw new Error('MAX: invalid polygon');
            const vs = new Uint32Array(d);
            for (let k = 0; k < d; k++, o += 4) vs[k] = dv.getUint32(o, true);
            const flags = dv.getUint16(o, true); o += 2;
            let s = 0, m = 0, diag = null;
            if (flags & 0x01) { s = dv.getUint32(o, true); o += 4; }
            if (flags & 0x08) { m = dv.getUint16(o, true); o += 2; }
            if (flags & 0x10) o += 4;
            if (flags & 0x20) { diag = new Uint32Array(2 * (d - 3)); for (let k = 0; k < diag.length; k++, o += 4) diag[k] = dv.getUint32(o, true); }
            if (flags & ~0x39) throw new Error(`MAX: unknown polygon flags ${flags.toString(16)}`);
            polys.push({ vs, s, m, diag });
        }
        polyList = polys;
        // UV channel 1: 0x0124 (channel) followed by 0x0128 (vertices) and 0x012b (faces)
        let mapFaces = null;
        const kids = sc.children(mesh);
        for (let k = 0; k + 2 < kids.length; k++) {
            if (kids[k].id !== 0x0124 || sc.i32(kids[k]) !== 1 || kids[k + 1].id !== 0x0128 || kids[k + 2].id !== 0x012b) continue;
            const mv = kids[k + 1], mf = kids[k + 2];
            const n = sc.u32(mv);
            uvs = new Float32Array(n * 2);
            for (let i = 0; i < n; i++) { uvs[i * 2] = dv.getFloat32(mv.start + 4 + i * 12, true); uvs[i * 2 + 1] = dv.getFloat32(mv.start + 8 + i * 12, true); }
            mapFaces = [];
            for (let q = mf.start; q + 4 <= mf.end && mapFaces.length < nf;) {
                const d = dv.getUint32(q, true); q += 4;
                const a = new Uint32Array(d);
                for (let j = 0; j < d; j++, q += 4) a[j] = dv.getUint32(q, true);
                mapFaces.push(a);
            }
            if (mapFaces.length !== nf || mapFaces.some((a, j) => a.length !== polys[j].vs.length)) { uvs = null; mapFaces = null; }
            else polys.forEach((p, j) => { p.uv = mapFaces[j]; });   // per corner, for modifier stacks (evaluateStack)
            break;
        }
        // triangulate: MAX's own diagonals, otherwise a fan
        let nt = 0;
        for (const p of polys) nt += p.vs.length - 2;
        tri = new Uint32Array(nt * 3); sg = new Uint32Array(nt); mat = new Uint16Array(nt);
        if (mapFaces) tuv = new Uint32Array(nt * 3);
        let t = 0;
        polys.forEach((p, j) => {
            for (const [a, b, cc] of triangulate(p.vs.length, p.diag)) {
                tri[t * 3] = p.vs[a]; tri[t * 3 + 1] = p.vs[b]; tri[t * 3 + 2] = p.vs[cc];
                if (tuv) { const mfj = mapFaces[j]; tuv[t * 3] = mfj[a]; tuv[t * 3 + 1] = mfj[b]; tuv[t * 3 + 2] = mfj[cc]; }
                sg[t] = p.s; mat[t] = p.m;
                t++;
            }
        });
        if (t < nt) { tri = tri.subarray(0, t * 3); sg = sg.subarray(0, t); mat = mat.subarray(0, t); if (tuv) tuv = tuv.subarray(0, t * 3); }
    }
    const nv = P.length / 3;
    for (let i = 0; i < tri.length; i++) if (tri[i] >= nv) throw new Error('MAX: invalid vertex index');
    if (tuv && uvs) for (let i = 0; i < tuv.length; i++) if (tuv[i] >= uvs.length / 2) { tuv = null; uvs = null; break; }
    return { P, tri, tuv, uvs, sg, mat, normals, normalIndex, polys: poly ? polyList : null };
}

// Explicit normals of an Editable Mesh (0x23a0): 0x0110 normals (count + xyz), 0x0120 face count, then per face
// 0x0124 (face) + 0x0128 { 0x0200: three normal indices, 0x0210: flags }. Read in one pass without chunk objects –
// one entry per face (millions in large files). normalIndex: per corner, 0xffffffff = none (face normal)
function readNormalSpec(sc, spec, nf) {
    if (!spec?.container) return { normals: null, normalIndex: null };
    const dv = sc.dv;
    let normals = null, normalIndex = null, face = -1;
    const head = o => {
        const id = dv.getUint16(o, true);
        let len = dv.getUint32(o + 2, true), h = 6, container;
        if (len === 0) { const lo = dv.getUint32(o + 6, true), hi = dv.getUint32(o + 10, true); container = (hi & 0x80000000) !== 0; len = (hi & 0x7fffffff) * 2 ** 32 + lo; h = 14; }
        else { container = (len & 0x80000000) !== 0; len &= 0x7fffffff; }
        return { id, start: o + h, end: o + len, container };
    };
    for (let o = spec.start; o + 6 <= spec.end;) {
        const c = head(o);
        if (c.end > spec.end || c.end <= o) return { normals: null, normalIndex: null };
        if (c.id === 0x0110 && !c.container) {
            const n = dv.getUint32(c.start, true);
            if (c.end - c.start < 4 + n * 12) return { normals: null, normalIndex: null };
            normals = new Float32Array(n * 3);
            for (let i = 0; i < n * 3; i++) normals[i] = dv.getFloat32(c.start + 4 + i * 4, true);
        } else if (c.id === 0x0120 && !c.container) {
            if (dv.getUint32(c.start, true) !== nf) return { normals: null, normalIndex: null };
            normalIndex = new Uint32Array(nf * 3).fill(0xffffffff);
        } else if (c.id === 0x0124 && !c.container) {
            face = dv.getUint32(c.start, true);
        } else if (c.id === 0x0128 && c.container && normalIndex && face >= 0 && face < nf) {
            for (let q = c.start; q + 6 <= c.end;) {
                const k = head(q);
                if (k.end > c.end || k.end <= q) break;
                if (k.id === 0x0200 && k.end - k.start >= 12)
                    for (let j = 0; j < 3; j++) normalIndex[face * 3 + j] = dv.getUint32(k.start + j * 4, true);
                q = k.end;
            }
        }
        o = c.end;
    }
    if (!normals || !normalIndex) return { normals: null, normalIndex: null };
    const n = normals.length / 3;
    for (let i = 0; i < normalIndex.length; i++) if (normalIndex[i] !== 0xffffffff && normalIndex[i] >= n) normalIndex[i] = 0xffffffff;
    return { normals, normalIndex };
}

// Triangles of a polygon with d corners: the diagonals (corner pairs) split it, the pieces left over as fans
function triangulate(d, diag) {
    if (d === 3) return [[0, 1, 2]];
    let pieces = [Array.from({ length: d }, (_, k) => k)];
    if (diag) for (let k = 0; k + 1 < diag.length; k += 2) {
        const a = diag[k], b = diag[k + 1];
        const i = pieces.findIndex(p => p.length > 3 && p.includes(a) && p.includes(b));
        if (i < 0) continue;
        const p = pieces[i], ia = p.indexOf(a), ib = p.indexOf(b);
        const [x, y] = ia < ib ? [ia, ib] : [ib, ia];
        if (y - x < 2 || (x === 0 && y === p.length - 1)) continue;   // neighbours: no diagonal
        pieces.splice(i, 1, p.slice(x, y + 1), [...p.slice(y), ...p.slice(0, x + 1)]);
    }
    const out = [];
    for (const p of pieces) for (let k = 1; k + 1 < p.length; k++) out.push([p[0], p[k], p[k + 1]]);
    return out;
}

/**
 * Buffers of one geometry, split by material ID: [{ material, positions, normals, uvs, index }].
 * Normals: explicit ones (Editable Mesh, e.g. CAD imports – no smoothing groups then), otherwise from the
 * smoothing groups (a corner averages the faces at its vertex that share a group with its face; no group = flat).
 * Corners with the same vertex, UV and normal welded.
 */
export function buildMaxGeometry(described, g) {
    const { chunks: sc, objects, geometries } = described;
    const entry = geometries[g];
    let raw;
    // a mesh from the file under nothing but Normal modifiers: turned on its faces, UVs and material IDs kept
    const onlyNormal = !entry.shape && !entry.primitive && entry.stack?.every(op => op.type === 'normal' || op.type === 'none');
    if (!onlyNormal && (entry.shape || entry.primitive || entry.stack?.length)) raw = evaluateStack(sc, objects, entry);
    else {
        raw = readFaces(sc, objects[entry.object], entry.poly);
        if (raw && onlyNormal) for (const op of entry.stack) if (op.type === 'normal') normalFaces(raw.P, raw.tri, op, raw.tuv);
        // smoothing by angle (30°), not the file's groups; normals stored in the file (CAD imports) win where they exist –
        // what MAX shows (the angle rule tilted the corners of long thin triangles towards chamfers within 30°: streaks)
        if (raw) raw.cornerN = fileNormals(raw, creaseCornerNormals(raw.P, raw.tri), !entry.stack?.some(op => op.type === 'normal'));
    }
    if (!raw || !raw.tri.length) return [];
    const { P, tri, tuv, uvs, mat } = raw;
    const nv = P.length / 3, nf = tri.length / 3;
    const CN = raw.cornerN || cornerNormals(raw);
    // weld: per vertex a chain of output vertices (same UV index and normal → reuse)
    let cap = Math.max(16, Math.ceil(nv * 1.3));
    let OP = new Float32Array(cap * 3), ON = new Float32Array(cap * 3), OU = uvs ? new Float32Array(cap * 2) : null;
    let UVI = new Int32Array(cap), next = new Int32Array(cap);
    const head = new Int32Array(nv).fill(-1);
    let count = 0;
    const grow = () => {
        cap *= 2;
        const g2 = (a, k) => { const b = new a.constructor(cap * k); b.set(a); return b; };
        OP = g2(OP, 3); ON = g2(ON, 3); if (OU) OU = g2(OU, 2); UVI = g2(UVI, 1); next = g2(next, 1);
    };
    const corner = new Uint32Array(tri.length);
    for (let i = 0; i < tri.length; i++) {
        const v = tri[i];
        const nx = CN[i * 3], ny = CN[i * 3 + 1], nz = CN[i * 3 + 2];
        const ui = tuv ? tuv[i] : -1;
        let found = -1;
        for (let k = head[v]; k >= 0; k = next[k]) {
            if (UVI[k] !== ui) continue;
            if (Math.abs(ON[k * 3] - nx) > 1e-4 || Math.abs(ON[k * 3 + 1] - ny) > 1e-4 || Math.abs(ON[k * 3 + 2] - nz) > 1e-4) continue;
            found = k;
            break;
        }
        if (found < 0) {
            if (count >= cap) grow();
            found = count++;
            OP[found * 3] = P[v * 3]; OP[found * 3 + 1] = P[v * 3 + 1]; OP[found * 3 + 2] = P[v * 3 + 2];
            ON[found * 3] = nx; ON[found * 3 + 1] = ny; ON[found * 3 + 2] = nz;
            if (OU) { OU[found * 2] = ui >= 0 ? uvs[ui * 2] : 0; OU[found * 2 + 1] = ui >= 0 ? uvs[ui * 2 + 1] : 0; }
            UVI[found] = ui;
            next[found] = head[v];
            head[v] = found;
        }
        corner[i] = found;
    }
    // triangles per material ID → compact buffers
    const perMat = new Map();
    for (let f = 0; f < nf; f++) perMat.set(mat[f], (perMat.get(mat[f]) || 0) + 1);
    const local = new Int32Array(count);
    const out = [];
    for (const [material, n] of perMat) {
        const index = new Uint32Array(n * 3);
        local.fill(-1);
        let w = 0, nvOut = 0;
        for (let f = 0; f < nf; f++) {
            if (mat[f] !== material) continue;
            for (let k = 0; k < 3; k++) {
                const c = corner[f * 3 + k];
                if (local[c] < 0) local[c] = nvOut++;
                index[w++] = local[c];
            }
        }
        const positions = new Float32Array(nvOut * 3), normals = new Float32Array(nvOut * 3), uvOut = OU ? new Float32Array(nvOut * 2) : null;
        for (let c = 0; c < count; c++) {
            const l = local[c];
            if (l < 0) continue;
            positions.set(OP.subarray(c * 3, c * 3 + 3), l * 3);
            normals.set(ON.subarray(c * 3, c * 3 + 3), l * 3);
            if (uvOut) uvOut.set(OU.subarray(c * 2, c * 2 + 2), l * 2);
        }
        out.push({ material, positions, normals, uvs: uvOut, index });
    }
    return out;
}

/**
 * Polygon mesh of a geometry before its TurboSmooth / MeshSmooth: { P, faces: [{ v, uv?, mat }], uvs?, iterations,
 * after: modifiers above it } – null without such a modifier (tools: the sample scene's USD keeps the coarse mesh and
 * marks it for subdivision)
 */
export function buildMaxCage(described, g) {
    const { chunks: sc, objects, geometries } = described;
    const entry = geometries[g];
    if (!entry?.stack?.some(op => op.type === 'turbosmooth')) return null;
    const r = evaluateStack(sc, objects, entry, { cage: true });
    return r?.faces ? r : null;
}

// Modifier stack → raw faces. States: polygon mesh { P, faces } (primitives, Editable Poly – TurboSmooth needs
// polygons), triangle mesh { P, tri, N } (Editable Mesh, Extrude, Shell); deformers move points of either.
function evaluateStack(sc, objects, entry, { cage = false } = {}) {
    let poly = null, tris = null;
    if (entry.primitive) {
        poly = primitive(entry.primitive.kind, entry.primitive);
        if (entry.primitive.baseToPivot) for (let i = 2; i < poly.P.length; i += 3) poly.P[i] += entry.primitive.radius;
    } else if (!entry.shape) {
        const base = readFaces(sc, objects[entry.object], entry.poly);
        if (!base) return null;
        // meshes from the file: smoothed by angle (30°) at the end, their smoothing groups / normals are not used
        // polygons keep their UVs per corner (TurboSmooth / MeshSmooth subdivide them, Edit Poly keeps them)
        const uvOk = base.uvs && base.polys?.every(p => p.uv && Array.prototype.every.call(p.uv, x => x < base.uvs.length / 2));
        if (base.polys) poly = { P: Array.from(base.P), faces: base.polys.map(p => ({ v: Array.from(p.vs), sg: 0, mat: p.m, ...(uvOk ? { uv: Array.from(p.uv) } : {}) })), crease: true, uvs: uvOk ? Array.from(base.uvs) : null };
        else tris = { P: base.P, tri: base.tri, N: creaseCornerNormals(base.P, base.tri) };
    }
    const asTris = () => { if (poly) { const r = polyToRaw(poly); tris = { P: r.P, tri: r.tri, N: poly.crease ? creaseCornerNormals(r.P, r.tri) : cornerNormals(r) }; poly = null; } };
    const asPoly = () => {
        if (!tris) return;
        const faces = [];
        for (let t = 0; t < tris.tri.length; t += 3) faces.push({ v: [tris.tri[t], tris.tri[t + 1], tris.tri[t + 2]], sg: 1 });
        poly = { P: Array.from(tris.P), faces };
        tris = null;
    };
    if (entry.render) poly = sweepSplines(readShape(sc, objects[entry.object], entry.text), entry.render);
    const unwraps = [];   // Unwrap UVW on triangle meshes: the topmost whose stored mesh matches ours gives the UVs
    for (const op of entry.stack) {
        if (op.type === 'extrude') { tris = extrude(readShape(sc, objects[entry.object], entry.text), op); poly = null; continue; }
        if (op.type === 'shell') { asTris(); if (tris) tris = shell(tris, op); continue; }
        // cage: the polygon mesh going into the (first) smoothing, its iterations and what follows (sample scene as USD –
        // the renderer subdivides)
        if (op.type === 'turbosmooth' && cage) { asPoly(); return poly ? { ...poly, iterations: op.iterations, after: entry.stack.slice(entry.stack.indexOf(op) + 1) } : null; }
        if (op.type === 'turbosmooth') { asPoly(); if (poly) poly = turboSmooth(poly, op.iterations); continue; }   // smooth everywhere (as MAX), UVs along
        if (op.type === 'capholes') { if (poly) poly = { ...capHoles(poly), crease: poly.crease }; else if (tris) tris = capHoles(tris); continue; }
        if (op.type === 'none') continue;
        if (op.type === 'tessellate') { asTris(); if (tris) { const t = tessellate(tris, op); tris = { ...t, N: creaseCornerNormals(t.P, t.tri) }; } continue; }
        if (op.type === 'normal') {
            asTris();
            if (tris && normalFaces(tris.P, tris.tri = Uint32Array.from(tris.tri), op)) tris.N = creaseCornerNormals(tris.P, tris.tri);
            continue;
        }
        if (op.type === 'unwrap') {
            // polygons: its UVs at once when its stored mesh matches (TurboSmooth above carries them on); triangle
            // meshes: tried at the end
            if (poly) { const uv = unwrapUVs(poly.P, poly.faces, readUnwrap(sc, op)); if (uv) poly.uvs = Array.from(uv); }
            else unwraps.push(op);
            continue;
        }
        if (op.type === 'editpoly') {
            // deleting faces needs the polygons (the selection counts them); moves work on either state
            if (op.steps.some(t => t.op === 'delete')) asPoly();
            const state = poly || tris;
            if (!state || !editPoly(state, op.steps)) return null;
            if (tris) tris.N = creaseCornerNormals(tris.P, tris.tri);
            continue;
        }
        const P = poly ? poly.P : tris?.P;
        if (!P) continue;
        if (op.type === 'bend') bend(P, op);
        else if (op.type === 'ffd') ffd(P, op);
        else if (op.type === 'noise') noise(P, op);
        if (tris) tris.N = creaseCornerNormals(tris.P, tris.tri);   // moved points: the stored normals no longer fit
    }
    if (unwraps.length) {
        // triangle meshes: as polygons (one per triangle) – their normals stay
        const N = tris?.N;
        if (tris) asPoly();
        let uvs = null;
        for (let k = unwraps.length - 1; k >= 0 && !uvs && poly; k--) uvs = unwrapUVs(poly.P, poly.faces, readUnwrap(sc, unwraps[k]));
        if (poly && N && !poly.crease) {
            const r = polyToRaw(poly, uvs);
            r.cornerN = N;
            return r;
        }
        if (poly && uvs) poly.uvs = Array.from(uvs);
    }
    if (poly) {
        const r = polyToRaw(poly, poly.uvs ? Float32Array.from(poly.uvs) : null);
        if (poly.crease) r.cornerN = creaseCornerNormals(r.P, r.tri);
        return r;
    }
    if (!tris || !tris.tri.length) return null;
    const nf = tris.tri.length / 3;
    return { P: tris.P instanceof Float32Array ? tris.P : Float32Array.from(tris.P), tri: tris.tri, tuv: null, uvs: null, sg: new Uint32Array(nf), mat: new Uint16Array(nf), cornerN: tris.N };
}

/** stored mesh of an Unwrap UVW op ({ type: 'unwrap' } of a geometry's stack) – tools (sample scene) */
export const readMaxUnwrap = (described, op) => readUnwrap(described.chunks, op);

// stored mesh of an Unwrap UVW (layout: modifier() in describeMax)
function readUnwrap(sc, { tv, fc, pts }) {
    const dv = sc.dv, ntv = sc.u32(tv), nf = sc.u32(fc), np = sc.u32(pts);
    const uv = new Float32Array(ntv * 2);
    for (let i = 0; i < ntv; i++) { uv[i * 2] = dv.getFloat32(tv.start + 4 + i * 24, true); uv[i * 2 + 1] = dv.getFloat32(tv.start + 8 + i * 24, true); }
    const faces = [];
    for (let f = 0, o = fc.start + 4; f < nf; f++) {
        if (o + 4 > fc.end) return { uv, faces: [], points: new Float32Array(0) };
        const deg = dv.getUint32(o, true);
        if (deg < 3 || deg > 64 || o + 16 + deg * 8 > fc.end) return { uv, faces: [], points: new Float32Array(0) };   // other layout
        const t = [], g = [];
        for (let k = 0; k < deg; k++) { t.push(dv.getUint32(o + 4 + k * 4, true)); g.push(dv.getUint32(o + 16 + deg * 4 + k * 4, true)); }
        if (t.every(x => x < ntv) && g.every(x => x < np)) faces.push({ tv: t, geo: g });
        o += 16 + deg * 8;
    }
    return { uv, faces, points: Float32Array.from(sc.floats(pts, np * 3, 4)) };
}

// Normal per corner of raw faces: explicit normal, otherwise the faces at the vertex sharing a smoothing group
// with the corner's face (none: flat)
/**
 * Explicit normals of the file (0x23a0, per corner) over the angle-smoothed ones `CN`: only for a mesh as stored (no
 * modifier moved or turned its faces) and only where the stored normal lies on the face's side (≥ 0.2 along its
 * normal – a broken one keeps the computed normal). CN is changed in place.
 */
function fileNormals({ P, tri, normals: NS, normalIndex: NI }, CN, asStored) {
    if (!asStored || !NI || !NS) return CN;
    for (let f = 0; f < tri.length / 3; f++) {
        const a = tri[f * 3] * 3, b = tri[f * 3 + 1] * 3, c = tri[f * 3 + 2] * 3;
        const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
        const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
        const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
        const fl = Math.hypot(fx, fy, fz);
        if (!(fl > 0)) continue;
        for (let k = 0; k < 3; k++) {
            const i = f * 3 + k, ni = NI[i];
            if (ni === 0xffffffff) continue;
            const nx = NS[ni * 3], ny = NS[ni * 3 + 1], nz = NS[ni * 3 + 2], nl = Math.hypot(nx, ny, nz);
            if (!(nl > 0) || (nx * fx + ny * fy + nz * fz) / (nl * fl) < 0.2) continue;
            CN[i * 3] = nx / nl; CN[i * 3 + 1] = ny / nl; CN[i * 3 + 2] = nz / nl;
        }
    }
    return CN;
}

function cornerNormals({ P, tri, sg, normals: NS, normalIndex: NI }) {
    const nv = P.length / 3, nf = tri.length / 3;
    const CN = new Float32Array(tri.length * 3);
    // face normals (area-weighted)
    const fn = new Float32Array(nf * 3);
    for (let f = 0; f < nf; f++) {
        const a = tri[f * 3] * 3, b = tri[f * 3 + 1] * 3, c = tri[f * 3 + 2] * 3;
        const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
        const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
        fn[f * 3] = uy * vz - uz * vy; fn[f * 3 + 1] = uz * vx - ux * vz; fn[f * 3 + 2] = ux * vy - uy * vx;
    }
    // faces per vertex (CSR)
    const start = new Uint32Array(nv + 1);
    for (let i = 0; i < tri.length; i++) start[tri[i] + 1]++;
    for (let v = 0; v < nv; v++) start[v + 1] += start[v];
    const fill = start.slice(0, nv), faces = new Uint32Array(tri.length);
    for (let i = 0; i < tri.length; i++) faces[fill[tri[i]]++] = (i / 3) | 0;

    for (let i = 0; i < tri.length; i++) {
        const v = tri[i], f = (i / 3) | 0, s = sg[f];
        let nx = 0, ny = 0, nz = 0;
        const ni = NI ? NI[i] : 0xffffffff;
        if (ni !== 0xffffffff) { nx = NS[ni * 3]; ny = NS[ni * 3 + 1]; nz = NS[ni * 3 + 2]; }   // explicit normal
        else if (s) {
            for (let k = start[v]; k < start[v + 1]; k++) {
                const h = faces[k];
                if (h === f || (sg[h] & s)) { nx += fn[h * 3]; ny += fn[h * 3 + 1]; nz += fn[h * 3 + 2]; }
            }
        } else { nx = fn[f * 3]; ny = fn[f * 3 + 1]; nz = fn[f * 3 + 2]; }
        const len = Math.hypot(nx, ny, nz) || 1;
        CN[i * 3] = nx / len; CN[i * 3 + 1] = ny / len; CN[i * 3 + 2] = nz / len;
    }
    return CN;
}
