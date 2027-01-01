// DAL 012 scene reader. Statements end at newlines, except lists, whose binary
// contents can include ANY delimiter. Skip by element count before decoding text.
// Pure data only. Never load a plug-in or open a path named by a scene.
import { ENCODE_KEY, ENCODE_LIMIT, xorDecode } from './bip-xor.js';
import { decodeSurface, faceOutwards, patchesOf, tessellateBody } from './bip-surface.js';
const utf8 = new TextDecoder();
const bytesOf = data => ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
const header = data => utf8.decode(bytesOf(data).subarray(0, 32)).match(/^\/\/---[a-z]+:dal:(\d+)---/);

export function isBipFile(data) {
    return !!header(data);
}

function unhex(s) {
    if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('Invalid .bip hex string');
    const bytes = new Uint8Array(s.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    return bytes;
}

function atom(word) {
    if (word.startsWith('"')) return word.slice(1, -1);
    if (word.startsWith('xX')) return utf8.decode(unhex(word.slice(2)));
    if (word === 'on' || word === 'off') return word === 'on';
    return Number.isFinite(+word) ? +word : word;
}

/** What the reader needs of a file: its size and read(at, length) → bytes. whole: the bytes are in memory (lists get views of them) */
export function bytesSource(data) {
    const bytes = bytesOf(data);
    return { size: bytes.length, whole: true, read: (at, length) => bytes.subarray(at, at + length) };
}
const WINDOW = 4 << 20;

// Binary lists start with 01 02 03, a type, then a little-endian length. They are skipped, not read: a list is
// { type, count, at, size } (readLists gets its bytes) – the structure of a file of gigabytes needs a few MB of it.
function* statements(source, progress) {
    const { size } = source;
    let pos = 0, last = 0, tokens = [], inList = false;
    let bytes = source.read(0, WINDOW), base = 0, marker = bytes.indexOf(1);   // window at base, next list in it
    const load = length => { bytes = source.read(pos, length); base = pos; marker = bytes.indexOf(1); };
    while (pos < size) {
        if (pos - last > 256 * 1024) { progress?.(pos / size); last = pos; }
        if (pos >= base + bytes.length) load(WINDOW);
        let p = pos - base;
        if (marker >= 0 && marker < p) marker = bytes.indexOf(1, p);
        if (p === marker) {
            if (p + 8 > bytes.length) { load(WINDOW); p = 0; }
            if (p + 8 > bytes.length || bytes[p + 1] !== 2 || bytes[p + 2] !== 3) throw new Error('Invalid .bip list header');
            const type = String.fromCharCode(bytes[p + 3]), count = (bytes[p + 4] | bytes[p + 5] << 8 | bytes[p + 6] << 16 | bytes[p + 7] << 24) >>> 0;
            const width = type === 'b' ? 1 : 'DGJi'.includes(type) ? 4 : type === 'T' ? 8 : 0;
            if (!width) throw new Error('Unsupported .bip array type ' + type);
            const list = { type, count, at: pos + 8, size: count * width };
            pos = list.at + list.size;
            if (pos > size) throw new Error('Truncated .bip list');
            if (source.whole || type === 'i') list.bytes = source.read(list.at, list.size);
            tokens.push(list);
            continue;
        }
        let end = bytes.indexOf(10, p);
        if (marker >= 0 && (end < 0 || marker < end)) end = marker;
        if (end < 0) {
            if (base + bytes.length < size) { load(Math.max(WINDOW, 2 * (bytes.length - p))); continue; }   // the line goes on behind the window
            end = bytes.length;
        }
        const line = utf8.decode(bytes.subarray(p, end)).trim();
        if (line && !line.startsWith('//')) {
            for (const [word] of line.matchAll(/"[^"]*"|[^\s,\[\]{}"]+|[\[\]{}]/g)) {
                if (word === '[' || word === ']') inList = word === '[';
                tokens.push(atom(word));
            }
        }
        pos = base + end;
        if (end === marker) continue;
        pos++;
        if (!tokens.length || inList) continue;
        yield tokens;
        tokens = [];
    }
    if (tokens.length) throw new Error('Unclosed .bip list');
}

const isList = f => f?.at !== undefined && f.size !== undefined;
/** The fields of a geometry block with the bytes of their lists */
export function readLists(fields, source) {
    const out = { ...fields };
    for (const key in out) if (isList(out[key]) && !out[key].bytes) out[key] = { ...out[key], bytes: source.read(out[key].at, out[key].size) };
    return out;
}

function values(items) {
    if (items[0] !== '[') return items.length === 1 ? items[0] : items;
    const a = items[1];
    if (a?.type === 'i') return Array.from(new Uint32Array(a.bytes.slice().buffer));
    return isList(a) ? a : items.slice(1, -1);
}

function vector(data, Type) {
    if (Array.isArray(data)) {
        if (!data.every(Number.isFinite) || (Type === Uint32Array && !data.every(x => Number.isInteger(x) && x >= 0 && x <= 0xffffffff))) {
            throw new Error('Invalid .bip mesh values');
        }
        return new Type(data);
    }
    if (!data?.bytes || data.bytes.length % 4) return null;
    return new Type(data.bytes.slice().buffer);
}

function findXorConstant(src, maxAbs) {
    let best = 0, bestScore = -1;
    const buf = new ArrayBuffer(4), dv = new DataView(buf), tb = new Uint8Array(buf);
    const sampleLen = Math.min(src.length, 2048) & ~3;
    const threshold = (sampleLen >> 2) * 0.9;
    for (let c = 0; c < 256; c++) {
        let score = 0;
        for (let i = 0; i < sampleLen; i += 4) {
            const ki = i & 255;
            tb[0] = src[i] ^ ENCODE_KEY[ki] ^ c;
            tb[1] = src[i + 1] ^ ENCODE_KEY[ki + 1] ^ c;
            tb[2] = src[i + 2] ^ ENCODE_KEY[ki + 2] ^ c;
            tb[3] = src[i + 3] ^ ENCODE_KEY[ki + 3] ^ c;
            const f = dv.getFloat32(0, true);
            if (Number.isFinite(f) && Math.abs(f) <= maxAbs) score++;
        }
        if (score > bestScore) { bestScore = score; best = c; }
    }
    return bestScore >= threshold ? best : -1;
}

function findNormalConstant(src) {
    let best = -1, bestUnit = -1;
    const buf = new ArrayBuffer(4), dv = new DataView(buf), tb = new Uint8Array(buf);
    const sampleLen = Math.min(src.length, 2048) & ~3;
    const floatCount = sampleLen >> 2;
    for (let c = 0; c < 256; c++) {
        let inRange = 0;
        for (let i = 0; i < sampleLen; i += 4) {
            const ki = i & 255;
            tb[0] = src[i] ^ ENCODE_KEY[ki] ^ c;
            tb[1] = src[i + 1] ^ ENCODE_KEY[ki + 1] ^ c;
            tb[2] = src[i + 2] ^ ENCODE_KEY[ki + 2] ^ c;
            tb[3] = src[i + 3] ^ ENCODE_KEY[ki + 3] ^ c;
            const f = dv.getFloat32(0, true);
            if (Number.isFinite(f) && Math.abs(f) <= 1.001) inRange++;
        }
        if (inRange < floatCount * 0.9) continue;
        let unit = 0;
        const tripleLen = sampleLen - sampleLen % 12;
        for (let i = 0; i < tripleLen; i += 12) {
            let sq = 0;
            for (let j = 0; j < 12; j += 4) {
                const ki = (i + j) & 255;
                tb[0] = src[i + j] ^ ENCODE_KEY[ki] ^ c;
                tb[1] = src[i + j + 1] ^ ENCODE_KEY[ki + 1] ^ c;
                tb[2] = src[i + j + 2] ^ ENCODE_KEY[ki + 2] ^ c;
                tb[3] = src[i + j + 3] ^ ENCODE_KEY[ki + 3] ^ c;
                const f = dv.getFloat32(0, true);
                sq += f * f;
            }
            if (Math.abs(sq - 1) < 0.05) unit++;
        }
        if (unit > bestUnit) { bestUnit = unit; best = c; }
    }
    return best;
}

function findIndexConstant(src, maxIdx) {
    let best = 0, bestScore = -1;
    const buf = new ArrayBuffer(4), dv = new DataView(buf), tb = new Uint8Array(buf);
    const sampleLen = Math.min(src.length, 4096) & ~3;
    for (let c = 0; c < 256; c++) {
        let score = 0;
        for (let i = 0; i < sampleLen; i += 4) {
            const ki = i & 255;
            tb[0] = src[i] ^ ENCODE_KEY[ki] ^ c;
            tb[1] = src[i + 1] ^ ENCODE_KEY[ki + 1] ^ c;
            tb[2] = src[i + 2] ^ ENCODE_KEY[ki + 2] ^ c;
            tb[3] = src[i + 3] ^ ENCODE_KEY[ki + 3] ^ c;
            if (dv.getUint32(0, true) < maxIdx) score++;
        }
        if (score > bestScore) { bestScore = score; best = c; }
    }
    return bestScore >= (sampleLen >> 2) * 0.9 ? best : -1;
}

function decodeField(field, constant) {
    return { type: field.type, count: field.count, bytes: xorDecode(field.bytes, constant) };
}

// Only the first 8192 bytes are coded, the vertices behind them are plain: with the right constant the coded ones lie among
// those, and the triangles between them are short.
function nearPlain(vertSrc, vertIdx, candidates) {
    const coded = ENCODE_LIMIT / 12 | 0;   // whole vertices
    const plain = new Float32Array(vertSrc.slice(0, vertSrc.length & ~3).buffer);
    const index = new Uint32Array(vertIdx.buffer, vertIdx.byteOffset, vertIdx.byteLength >> 2);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = (coded + 1) * 3; i < plain.length; i++) { lo[i % 3] = Math.min(lo[i % 3], plain[i]); hi[i % 3] = Math.max(hi[i % 3], plain[i]); }
    const margin = lo.map((x, k) => 0.5 * (hi[k] - x));
    const near = [];
    for (let t = 0; t + 2 < index.length && near.length < 3000; t += 3) if (Math.min(index[t], index[t + 1], index[t + 2]) < coded) near.push(t);
    const edge = (a, b) => Math.hypot(plain[a] - plain[b], plain[a + 1] - plain[b + 1], plain[a + 2] - plain[b + 2]);
    const head = new Uint8Array(plain.buffer, 0, ENCODE_LIMIT);
    let best = candidates[0], least = Infinity;
    for (const c of candidates) {
        for (let i = 0; i < ENCODE_LIMIT; i++) head[i] = vertSrc[i] ^ ENCODE_KEY[i & 255] ^ c;
        let outside = 0, length = 0;
        for (let i = 0; i < coded * 3; i++) if (!(plain[i] >= lo[i % 3] - margin[i % 3] && plain[i] <= hi[i % 3] + margin[i % 3])) outside++;
        for (const t of near) length += edge(index[t] * 3, index[t + 1] * 3) + edge(index[t] * 3, index[t + 2] * 3);
        const score = length * (1 + 10 * outside / (coded * 3));
        if (score < least) { least = score; best = c; }
    }
    return best;
}

// UVs follow the surface: the lengths of a triangle's edges in the texture and in space have about one ratio. Spread of
// that ratio (log) over the triangles with coded UVs for each constant → { constant, spread } of the least, -1 = none
function findUvConstant(src, positions, vertIdx, uvIdx) {
    const coded = ENCODE_LIMIT / 8 | 0, uv = new Float32Array(src.slice(0, src.length & ~3).buffer), head = new Uint8Array(uv.buffer, 0, Math.min(ENCODE_LIMIT, uv.byteLength));
    const edges = [];   // pairs of UVs, length in space
    for (let t = 0; t + 2 < uvIdx.length && edges.length < 6000; t += 3) {
        if (Math.min(uvIdx[t], uvIdx[t + 1], uvIdx[t + 2]) >= coded) continue;
        for (let k = 0; k < 3; k++) {
            const i = t + k, j = t + (k + 1) % 3, a = vertIdx[i] * 3, b = vertIdx[j] * 3;
            const length = Math.hypot(positions[a] - positions[b], positions[a + 1] - positions[b + 1], positions[a + 2] - positions[b + 2]);
            if (length > 0 && Math.max(uvIdx[i], uvIdx[j]) * 2 + 1 < uv.length) edges.push(uvIdx[i] * 2, uvIdx[j] * 2, Math.log(length));
        }
    }
    let constant = -1, spread = Infinity;
    for (let c = 0; c < 256; c++) {
        for (let i = 0; i < head.length; i++) head[i] = src[i] ^ ENCODE_KEY[i & 255] ^ c;
        let usable = true;
        for (let i = 0; i < head.length >> 2 && usable; i++) usable = Math.abs(uv[i]) <= 1e7;
        if (!usable) continue;
        let n = 0, sum = 0, squares = 0;
        for (let i = 0; i < edges.length; i += 3) {
            const length = Math.hypot(uv[edges[i]] - uv[edges[i + 1]], uv[edges[i] + 1] - uv[edges[i + 1] + 1]);
            const x = Math.max(Math.log(length), -50) - edges[i + 2];
            n++; sum += x; squares += x * x;
        }
        const s = n ? squares / n - (sum / n) ** 2 : 0;
        if (s < spread - 1e-9) { spread = s; constant = c; }
    }
    return { constant, spread };
}

function findVertexConstant(vertSrc, normals, vertIdx, normIdx, uvSpread) {
    const buf = new ArrayBuffer(4), dv = new DataView(buf), tb = new Uint8Array(buf);
    const sampleLen = Math.min(vertSrc.length, 2048) & ~3;
    const floatCount = sampleLen >> 2;
    function passAt(maxAbs) {
        const cands = [];
        for (let c = 0; c < 256; c++) {
            let valid = 0;
            for (let i = 0; i < sampleLen; i += 4) {
                const ki = i & 255;
                tb[0] = vertSrc[i] ^ ENCODE_KEY[ki] ^ c;
                tb[1] = vertSrc[i + 1] ^ ENCODE_KEY[ki + 1] ^ c;
                tb[2] = vertSrc[i + 2] ^ ENCODE_KEY[ki + 2] ^ c;
                tb[3] = vertSrc[i + 3] ^ ENCODE_KEY[ki + 3] ^ c;
                const f = dv.getFloat32(0, true);
                if (Number.isFinite(f) && Math.abs(f) <= maxAbs) valid++;
            }
            if (valid >= floatCount * 0.9) cands.push(c);
        }
        return cands;
    }
    const candidates = [...new Set([...passAt(100), ...passAt(1e4), ...passAt(1e6)])];   // the likelier sizes first
    if (!candidates.length) return -1;
    if (candidates.length === 1) return candidates[0];
    if (!vertIdx) return candidates[0];
    if (vertSrc.length > ENCODE_LIMIT + 36) return nearPlain(vertSrc, vertIdx, candidates);
    if (!normals) return candidates[0];
    normIdx ??= vertIdx;   // (no indices of their own: one normal per vertex)
    const nf = new Float32Array(normals.buffer, normals.byteOffset, normals.byteLength >> 2);
    const vi = new Uint32Array(vertIdx.buffer, vertIdx.byteOffset, vertIdx.byteLength >> 2);
    const ni = new Uint32Array(normIdx.buffer, normIdx.byteOffset, normIdx.byteLength >> 2);
    const triCount = Math.min(vi.length, ni.length) / 3 | 0;
    // how far the triangles are from the mean of their stored normals: clearly the least with the right constant. Where
    // that says nothing (a flat part across an axis is flat with every constant) the one its UVs fit to, then the one with
    // numbers of the usual size.
    let bestC = candidates[0], least = Infinity, usual = Infinity;
    const tied = [];
    const p = new Float32Array(vertSrc.byteLength >> 2), bytes = new Uint8Array(p.buffer);
    for (const c of candidates) {
        let size = 0, along = 0;
        for (let i = 0; i < bytes.length; i++) bytes[i] = i < ENCODE_LIMIT ? vertSrc[i] ^ ENCODE_KEY[i & 255] ^ c : vertSrc[i];
        for (const x of p) if (x) size += Math.abs(Math.log(Math.abs(x)));
        if (!(size < Infinity) || p.some(x => Math.abs(x) > 1e7)) continue;   // (every number counts, not 90 %)
        for (let t = 0; t < triCount * 3; t += 3) {
            const a = vi[t] * 3, b = vi[t + 1] * 3, d = vi[t + 2] * 3, n0 = ni[t] * 3, n1 = ni[t + 1] * 3, n2 = ni[t + 2] * 3;
            const ex = p[b] - p[a], ey = p[b + 1] - p[a + 1], ez = p[b + 2] - p[a + 2];
            const fx = p[d] - p[a], fy = p[d + 1] - p[a + 1], fz = p[d + 2] - p[a + 2];
            const x = ey * fz - ez * fy, y = ez * fx - ex * fz, z = ex * fy - ey * fx;
            const u = nf[n0] + nf[n1] + nf[n2], v = nf[n0 + 1] + nf[n1 + 1] + nf[n2 + 1], w = nf[n0 + 2] + nf[n1 + 2] + nf[n2 + 2];
            along += (x * u + y * v + z * w) / (Math.hypot(x, y, z) * Math.hypot(u, v, w)) || 0;
        }
        const bend = 1 - Math.abs(along) / triCount;
        tied.push({ c, bend, size });
        least = Math.min(least, bend);
    }
    for (const x of tied.filter(x => x.bend < least + 1e-7)) {
        const misfit = (uvSpread?.(x.c) ?? 0) * 1e6 + x.size / p.length;   // (usual: means of a few units)
        if (misfit < usual) { usual = misfit; bestC = x.c; }
    }
    return bestC;
}

function needsDecode(f) { return f?.bytes && 'DGJ'.includes(f.type); }

function decodeGeometry(fields) {
    const result = Object.create(null);
    const normC = needsDecode(fields.normals) ? findNormalConstant(fields.normals.bytes) : -1;
    if (normC >= 0) result.normals = decodeField(fields.normals, normC);
    else result.normals = fields.normals;
    const vertCount = (fields.vertices?.count ?? fields.vertices?.length / 3 ?? 0) / 3;
    const normCount = (result.normals?.count ?? result.normals?.length / 3 ?? 0) / 3;
    const uvCount = (fields.uv_tex?.count ?? fields.uv_tex?.length / 2 ?? 0) / 2;
    for (const [name, maxIdx] of [['triangles', vertCount], ['triangles_norm', normCount], ['triangles_uv', uvCount]]) {
        const f = fields[name];
        if (!needsDecode(f)) { result[name] = f; continue; }
        const c = findIndexConstant(f.bytes, maxIdx);
        result[name] = c >= 0 ? decodeField(f, c) : f;
    }
    if (!needsDecode(fields.vertices)) return null;
    const normBytes = normC >= 0 ? result.normals.bytes : null;
    const vertIdxBytes = result.triangles?.bytes ?? null;
    const normIdxBytes = result.triangles_norm?.bytes ?? null;
    const vi = vertIdxBytes && vector(result.triangles, Uint32Array), ti = vector(result.triangles_uv, Uint32Array) ?? vi;
    const uvFit = needsDecode(fields.uv_tex) && vi && ti?.length === vi.length
        ? vertices => findUvConstant(fields.uv_tex.bytes, vector(vertices, Float32Array), vi, ti) : null;
    const vertC = findVertexConstant(fields.vertices.bytes, normBytes, vertIdxBytes, normIdxBytes, uvFit && (c => uvFit(decodeField(fields.vertices, c)).spread));
    if (vertC < 0) return null;
    result.vertices = decodeField(fields.vertices, vertC);
    if (needsDecode(fields.uv_tex)) {
        const uvC = uvFit ? uvFit(result.vertices).constant : findXorConstant(fields.uv_tex.bytes, 100);
        const uv = uvC >= 0 ? decodeField(fields.uv_tex, uvC) : null;
        // (not readable: the part without UVs – it gets a box projection – rather than no part)
        result.uv_tex = uv && vector(uv, Float32Array).every(Number.isFinite) ? uv : null;
        if (!result.uv_tex) result.triangles_uv = null;
    } else result.uv_tex = fields.uv_tex;
    return result;
}

// One index per corner in three.js. Split positions only at normal/UV seams.
function assemblePart(fields) {
    const indices = vector(fields.triangles, Uint32Array);
    const count = (fields.vertices?.count ?? fields.vertices?.length) / 3;
    if (!indices?.length || indices.length % 3 || !Number.isInteger(count) || count <= 0) return null;
    if (indices.some(i => i >= count)) return null;
    const positions = vector(fields.vertices, Float32Array);
    const normals = vector(fields.normals, Float32Array);
    const uvs = vector(fields.uv_tex, Float32Array);
    const ni = vector(fields.triangles_norm, Uint32Array) ?? indices;
    const ti = vector(fields.triangles_uv, Uint32Array) ?? indices;
    const valid = (a, stride, ids) => !a || (a.length % stride === 0 && a.every(Number.isFinite)
        && ids.length === indices.length && ids.every(i => i < a.length / stride));
    if (!positions?.every(Number.isFinite) || !valid(normals, 3, ni) || !valid(uvs, 2, ti)) return null;
    if ((!normals || ni === indices) && (!uvs || ti === indices)) return { positions, normals, uvs, index: indices };
    // vertices per position as a chain (typed arrays: parts have millions of triangles)
    const index = new Uint32Array(indices.length), head = new Int32Array(count).fill(-1), next = new Int32Array(index.length);
    const from = new Uint32Array(index.length);   // vertex → a corner of it
    let vertices = 0;
    for (let i = 0; i < index.length; i++) {
        const v = indices[i];
        let id = head[v];
        while (id >= 0 && ((normals && ni[from[id]] !== ni[i]) || (uvs && ti[from[id]] !== ti[i]))) id = next[id];
        if (id < 0) { id = vertices++; from[id] = i; next[id] = head[v]; head[v] = id; }
        index[i] = id;
    }
    const pick = (a, stride, ids) => {
        const out = new Float32Array(vertices * stride);
        for (let v = 0; v < vertices; v++) for (let k = 0, at = ids[from[v]] * stride; k < stride; k++) out[v * stride + k] = a[at + k];
        return out;
    };
    return { positions: pick(positions, 3, indices), normals: normals && pick(normals, 3, ni), uvs: uvs && pick(uvs, 2, ti), index };
}

function meshPart(fields) {
    const encoded = ['vertices', 'normals', 'uv_tex', 'triangles', 'triangles_norm', 'triangles_uv']
        .some(key => fields[key]?.bytes && 'DGJ'.includes(fields[key].type));
    if (!encoded) {
        const part = assemblePart(fields);
        if (part) return part;
    }
    const decoded = decodeGeometry(fields);
    if (!decoded) return null;
    return assemblePart(decoded);
}

const filename = path => String(path).split(/[\\/]/).pop();

/** Structure only: nodes, materials, cameras, and the meshes with the fields of their geometry as they are in the file
 *  (geometry = triangles, nurbsSurfaces; nothing is decoded). source: bytesSource(data) or one that reads the file */
export function scanBip(source, onProgress) {
    const version = header(source.read(0, 32))?.[1];
    if (!version) throw new Error('Not a valid .bip file');
    if (version !== '012') throw new Error('Unsupported .bip version ' + version);
    const scene = { version, unitMm: 1, nodes: [], meshes: [], shaders: [], materials: [], cameras: [], sourceFiles: [], warnings: [] };
    const stack = [];
    for (const statement of statements(source, onProgress)) {
        const [key, ...args] = statement;
        const parent = stack.at(-1);
        if (key === '}') {
            if (!parent) throw new Error('Unexpected .bip closing brace');
            stack.pop();
            continue;
        }
        if (args.at(-1) === '{' || key === '{') {
            if (stack.length > 256) throw new Error('Excessive .bip nesting');
            const fields = Object.create(null);
            const block = { fields, parent: parent?.parent ?? -1 };
            if (key === '#define') {
                const [kind, name, type] = args;
                if (kind === 'shader') scene.shaders.push({ id: name, type, fields });
                if (kind === 'material') scene.materials.push({ name, fields });
                if (kind === 'matrix' && name === 'group_local_transform' && parent) parent.fields.local = fields;
                if (kind === 'object') {
                    block.mesh = { name, fields, geometry: null };
                    scene.meshes.push(block.mesh);
                }
            } else if (key === 'geometry' && parent?.mesh) {
                if (args[0] === 'triangles') parent.mesh.geometry = fields;
                else if (args[0] === 'nurbs') (parent.mesh.nurbsSurfaces ??= []).push(fields);
            } else if (key === 'group' || key === 'object') {
                block.parent = scene.nodes.push({ name: args[0], parent: block.parent, fields }) - 1;
            } else if (key === 'camera') scene.cameras.push({ name: args[0], fields });
            else if (key === 'image') scene.image = fields;
            else if (key === 'load') block.options = true;
            else if (key === 'node' && args[0] === 'lux.env.hdri') scene.environment = fields;
            stack.push(block);
        } else if (key === 'icon' && !parent && typeof args[0] === 'string' && args[0].startsWith('bX30')) {
            scene.preview = unhex(args[0].slice(4));   // (of the scene – model sets have pictures of their own)
        } else if (key === 'attribute' && args[0] === 'source file') {
            const name = filename(args[1]);
            scene.sourceFiles.push(name);
            if (parent?.parent >= 0) scene.nodes[parent.parent].source = name;
        } else if (key === 'attribute' && args[0] === 'model set' && parent?.parent >= 0) {
            scene.nodes[parent.parent].set = true;
        } else if (parent?.options && key === 'meter_scale' && Number.isFinite(args[0]) && args[0] > 0) {
            scene.unitMm = 1000 / args[0];
        } else if (parent && key !== 'attribute' && key !== 'progress') {
            if (args[0] === '!') (parent.fields.links ??= Object.create(null))[key] = args[1];
            else parent.fields[key] = values(args);
        }
    }
    if (stack.length) throw new Error('Truncated .bip scene');
    for (const mesh of scene.meshes) {
        mesh.id = mesh.fields.id;
        delete mesh.fields;
    }
    return scene;
}

/** The parts of scanned meshes that form one body (fields with their bytes: readLists): triangles as they are, NURBS
 *  surfaces as one part together. reduce(part) → part: applied to the meshes before they are turned outwards.
 *  null = not decodable */
export function decodeBody(meshes, { quality, reduce = part => part } = {}) {
    const parts = [], surfaces = [];
    for (const { geometry, nurbsSurfaces } of meshes) {
        let part = geometry && meshPart(geometry);
        if (part) {
            part = reduce(part);
            const { patch, count } = patchesOf(part);
            parts.push(faceOutwards(part, patch, count));
        } else for (const fields of nurbsSurfaces ?? []) { const surface = decodeSurface(fields); if (surface) surfaces.push(surface); }
    }
    const body = surfaces.length ? tessellateBody(surfaces, quality) : null;
    if (body) parts.push(body);
    return parts.length ? parts : null;
}

/** Triangles of a scanned mesh as the file names them (NURBS: 0) */
export const trianglesOf = ({ geometry }) => (geometry?.triangles?.count ?? geometry?.triangles?.length ?? 0) / 3;

/** A whole file at once: scanBip with all meshes decoded (mesh.parts) */
export function parseBip(data, onProgress) {
    const source = bytesSource(data), scene = scanBip(source, onProgress);
    for (const mesh of scene.meshes) {
        mesh.parts = decodeBody([mesh]) ?? [];
        mesh.nurbs = !!mesh.nurbsSurfaces;
        mesh.triangles = mesh.parts.length ? mesh.parts.reduce((s, p) => s + p.index.length / 3, 0) : trianglesOf(mesh);
        delete mesh.geometry;
        delete mesh.nurbsSurfaces;
    }
    onProgress?.(1);
    return scene;
}
