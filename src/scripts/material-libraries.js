// Own material libraries (docs/material-library.md "Eigene Bibliotheken"): packages `<name>.rindr-lib.zip` with
// materials in RINDR's lossless description plus their pictures – loaded from a file (material panel, drop), from the
// player's `libraries` attribute or converted from a MAX material library (.mat). In the library tab each one is a
// category of its own; its materials are presets with the id `lib:<library id>/<material id>` (material-presets.js),
// so dragging, assigning and the host API work as with the built-in ones. The app remembers loaded packages in this
// browser (IndexedDB) until they are removed – nothing is uploaded anywhere.
//
// Package (zip, stored):
//   library.json        { format: 'rindr-library', version: 1, id, name, revision, created, generator,
//                         materials: [{ id, name, params, graph?, maps?: { slot: { file, ...texture settings } },
//                                       render?: { reliefHeight, side, alphaTest, transparent, normalScale, bumpScale },
//                                       preview? }] }
//   textures/<file>     the pictures as they came (colour maps sRGB, others raw)
//   previews/<id>.png   sphere images (optional – RINDR renders its own)
import { MATERIAL_PRESETS, CUSTOM_CATEGORIES } from './material-presets.js';
import { textureFrom } from './material-transfer.js';
import { zipStore } from './zip.js';
import { debugLog } from './log.js';

export const LIBRARY_FORMAT = 'rindr-library';
export const LIBRARY_VERSION = 1;
export const LIBRARY_EXTENSION = '.rindr-lib.zip';
const PREFIX = 'lib:';

const libraries = new Map();    // id → { id, name, revision, created, materials, files: Map(path → Blob), persist }
const mapsCache = new Map();    // preset id → Promise<{ slot: THREE.Texture }>
const dataUrls = new Map();     // `<library id>/<file>` → data URL (scene files embed the pictures of used materials)
/** 'change' whenever a library is added or removed */
export const libraryEvents = new EventTarget();

/** preset id of a library material */
export const libraryPresetId = (libId, matId) => `${PREFIX}${libId}/${matId}`;
/** { lib, mat } of a preset id of an own library, else null */
export function parsePresetId(presetId) {
    if (typeof presetId !== 'string' || !presetId.startsWith(PREFIX)) return null;
    const i = presetId.indexOf('/', PREFIX.length);
    return i < 0 ? null : { lib: presetId.slice(PREFIX.length, i), mat: presetId.slice(i + 1) };
}
export const customLibraries = () => [...libraries.values()];
export const getLibrary = id => libraries.get(id) ?? null;
/** the library entry of a preset id (the library loaded): { library, material } */
export function libraryMaterial(presetId) {
    const p = parsePresetId(presetId);
    const library = p && libraries.get(p.lib);
    const material = library?.materials.find(m => m.id === p.mat);
    return material ? { library, material } : null;
}
/** a short description of the library a material came from (kept with the material, saved in scenes) */
export function originOf(presetId) {
    const hit = libraryMaterial(presetId);
    if (!hit) return null;
    const { library, material } = hit;
    const maps = Object.fromEntries(Object.entries(material.maps || {}).map(([slot, m]) => [slot, `${library.id}/${m.file}`]));
    return { id: library.id, name: library.name, revision: library.revision, material: material.id, ...(Object.keys(maps).length ? { maps } : {}) };
}

// --- packages ---

/** is this a library package? (by name, else by its directory) */
export async function isLibraryPackage(file) {
    if (/\.rindr-lib\.zip$/i.test(file.name)) return true;
    if (!/\.zip$/i.test(file.name)) return false;
    try {
        const { readZip } = await import('./splat/splat-formats.js');
        return readZip(await file.arrayBuffer(), { paths: true }).has('library.json');
    } catch { return false; }
}

/** package bytes → library (not registered) */
export async function readLibraryPackage(buffer) {
    const { readZip } = await import('./splat/splat-formats.js');
    const entries = readZip(buffer, { paths: true });
    const json = entries.get('library.json');
    if (!json) throw new Error('library.json missing');
    const meta = JSON.parse(new TextDecoder().decode(await json()));
    if (meta.format !== LIBRARY_FORMAT || !Array.isArray(meta.materials)) throw new Error('not a material library');
    if (meta.version > LIBRARY_VERSION) throw new Error(`library version ${meta.version}`);
    const files = new Map();
    for (const [path, read] of entries) if (path !== 'library.json') files.set(path, new Blob([await read()], { type: mimeOf(path) }));
    return { id: String(meta.id), name: String(meta.name || 'Library'), revision: Number(meta.revision) || 1, created: meta.created || null,
        generator: meta.generator || '', materials: meta.materials.filter(m => m && m.id && m.params), files };
}

/**
 * library → package bytes. materials: [{ id, name, params, graph?, maps?: { slot: { file, ...settings } }, render?,
 * preview? }]; files: Map(path → Blob) – the pictures (and previews) the materials name
 */
export async function writeLibraryPackage({ id, name, revision = 1, materials, files, generator = '' }) {
    const meta = { format: LIBRARY_FORMAT, version: LIBRARY_VERSION, id, name, revision, created: new Date().toISOString(), generator, materials };
    const entries = [{ name: 'library.json', data: new TextEncoder().encode(JSON.stringify(meta, null, 1)) }];
    for (const [path, blob] of files) entries.push({ name: path, data: new Uint8Array(await blob.arrayBuffer()) });
    return zipStore(entries);
}

const mimeOf = path => (/\.png$/i.test(path) ? 'image/png' : /\.jpe?g$/i.test(path) ? 'image/jpeg' : /\.webp$/i.test(path) ? 'image/webp' : 'application/octet-stream');

// --- registry ---

/**
 * Register a library (replaces one with the same id – a newer or older revision alike: the last one loaded counts).
 * persist: remember it in this browser (the package bytes; the app – an embedded player keeps it for the page only)
 */
export async function addLibrary(lib, { persist = false, bytes = null } = {}) {
    dropPresets(lib.id);
    libraries.set(lib.id, { ...lib, persist });
    CUSTOM_CATEGORIES.set(PREFIX + lib.id, lib.name);
    for (const m of lib.materials) {
        MATERIAL_PRESETS.push({
            libraryId: libraryPresetId(lib.id, m.id), category: PREFIX + lib.id, name: m.name,
            params: m.params, graph: m.graph || undefined, custom: { library: lib.id, revision: lib.revision, material: m.id, maps: m.maps || null, render: m.render || null },
        });
    }
    if (persist && bytes) await store('put', { id: lib.id, name: lib.name, revision: lib.revision, bytes, added: Date.now() }).catch(err => console.warn('[Libraries] not stored:', err?.message || err));
    debugLog('[Libraries] added', lib.name, `rev ${lib.revision}`, `${lib.materials.length} materials`);
    libraryEvents.dispatchEvent(new CustomEvent('change'));
    return libraries.get(lib.id);
}

/** remove a library (and from this browser); scene materials taken from it stay as they are */
export async function removeLibrary(id) {
    dropPresets(id);
    libraries.delete(id);
    CUSTOM_CATEGORIES.delete(PREFIX + id);
    await store('delete', id).catch(() => {});
    libraryEvents.dispatchEvent(new CustomEvent('change'));
}

function dropPresets(id) {
    for (let i = MATERIAL_PRESETS.length - 1; i >= 0; i--) if (MATERIAL_PRESETS[i].custom?.library === id) MATERIAL_PRESETS.splice(i, 1);
    for (const key of [...mapsCache.keys()]) if (parsePresetId(key)?.lib === id) mapsCache.delete(key);
}

/** package bytes (ArrayBuffer) → registered library */
export async function loadLibraryBytes(bytes, { persist = false } = {}) {
    const lib = await readLibraryPackage(bytes);
    return addLibrary(lib, { persist, bytes });
}

let stored = null;
/** the libraries remembered in this browser (once per page; failures leave them out) */
export function loadStoredLibraries() {
    stored ??= store('all').then(async rows => {
        for (const row of rows || []) {
            if (libraries.has(row.id)) continue;
            try { await addLibrary(await readLibraryPackage(row.bytes), { persist: true }); } catch (err) { console.warn('[Libraries] stored library unreadable:', row.name, err?.message || err); }
        }
    }).catch(err => debugLog('[Libraries] storage unavailable:', err?.message || err));
    return stored;
}

/** the stored package of a library (export as it came) – or a new package from the registry */
export async function libraryBytes(id) {
    const row = await store('get', id).catch(() => null);
    if (row?.bytes) return new Uint8Array(row.bytes);
    const lib = libraries.get(id);
    return lib ? writeLibraryPackage({ ...lib }) : null;
}

// --- pictures ---

/** the textures of a library material (loaded once; settings as written) → Promise<{ slot: THREE.Texture }> */
export function libraryMaps(presetId) {
    if (mapsCache.has(presetId)) return mapsCache.get(presetId);
    const hit = libraryMaterial(presetId);
    if (!hit || !hit.material.maps) return Promise.resolve({});
    const { library, material } = hit;
    const job = (async () => {
        const out = {};
        for (const [slot, s] of Object.entries(material.maps)) {
            const blob = library.files.get(s.file);
            if (!blob) continue;
            remember(`${library.id}/${s.file}`, blob);
            out[slot] = await textureFrom(blob, settingsOf(s)).catch(() => null);
            if (!out[slot]) delete out[slot];
        }
        return out;
    })();
    mapsCache.set(presetId, job);
    return job;
}

/** textures from data URLs a scene file carries (key → data URL) for the slots of a material: { slot: key } */
export async function embeddedMaps(maps, textures, settings = {}) {
    const out = {};
    for (const [slot, key] of Object.entries(maps || {})) {
        const url = textures?.[key];
        if (!url) continue;
        dataUrls.set(key, url);
        const blob = await (await fetch(url)).blob();
        out[slot] = await textureFrom(blob, settingsOf(settings[slot] || {})).catch(() => null);
        if (!out[slot]) delete out[slot];
    }
    return out;
}

/** the picture of a key as a data URL, when known (scene files embed them) */
export const pictureData = key => dataUrls.get(key) ?? null;

// data URL of a picture (async – ready long before a scene is saved)
function remember(key, blob) {
    if (dataUrls.has(key)) return;
    dataUrls.set(key, null);
    const reader = new FileReader();
    reader.onload = () => dataUrls.set(key, reader.result);
    reader.onerror = () => dataUrls.delete(key);
    reader.readAsDataURL(blob);
}

// texture settings as written (colour space as a word – three's constants are strings, kept as they are)
const settingsOf = s => ({
    colorSpace: s.colorSpace, flipY: s.flipY ?? true, wrapS: s.wrapS ?? 1000, wrapT: s.wrapT ?? 1000, channel: s.channel ?? 0,
    rotation: s.rotation ?? 0, name: s.file?.split('/').pop() || s.name || '',
    repeat: s.repeat || [1, 1], offset: s.offset || [0, 0], center: s.center || [0, 0],
});

// --- IndexedDB (the app's remembered packages) ---

const DB = 'rindr-libraries', STORE = 'packages';
let dbPromise = null;
function db() {
    dbPromise ??= new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('no IndexedDB')); return; }
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    return dbPromise;
}
async function store(op, arg) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const tx = d.transaction(STORE, op === 'all' || op === 'get' ? 'readonly' : 'readwrite');
        const s = tx.objectStore(STORE);
        const req = op === 'all' ? s.getAll() : op === 'get' ? s.get(arg) : op === 'put' ? s.put(arg) : s.delete(arg);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
