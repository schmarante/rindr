// The material panel on the UI page of a remote engine (notes/render-split.md stage 4): a mirror of the engine's material
// manager (material-manager.js – the reading part of its interface, plain descriptions without texture objects) and of
// its previews (engine/material-previews.js – the same descriptions, the images as bytes from the engine).
//   createMaterialsMirror(link, state) → { manager, previews, apply(message), thumbsMessage(message) }
// Commands go to the engine; changes the panel shows at once (name, parameters, a new material) are applied here too –
// the engine's next state replaces them. A new material gets its id here (the panel opens it right away).
import { createMaterialPreviews } from '../engine/material-previews.js';
import { MATERIAL_PRESETS, presetName } from '../material-presets.js';
import { t } from '../i18n.js';

let seq = 0;
const newId = () => `mat-${Date.now().toString(36)}-r${(seq++).toString(36)}`;

export function createMaterialsMirror(link, state) {
    const call = (name, ...args) => link.call('materials.call', name, args).catch(err => console.warn(`[Remote] materials.${name}:`, err.message));
    const entries = new Map();
    let usage = new Map();
    // (an EventTarget with the manager's methods; `list` as a getter – Object.assign would copy its value once)
    const manager = Object.assign(new EventTarget(), {
        get: id => entries.get(id) ?? null,
        usageCounts: () => new Map(usage),
        usage: id => usage.get(id) || 0,
        hasNameTwins() {
            const names = new Set();
            for (const { def } of entries.values()) { if (names.has(def.name)) return true; names.add(def.name); }
            return false;
        },
        toJSON(ids = [...entries.keys()]) {
            return {
                format: 'step-viewer-materials', version: 1,
                materials: ids.map(id => entries.get(id)).filter(Boolean).map(({ def }) => ({
                    id: def.id, name: def.name, source: def.source, libraryId: def.libraryId, params: def.params,
                    graph: def.graph || undefined, origin: def.origin || undefined, modified: def.modified || undefined,
                })),
            };
        },
        // commands (what the panel sees at once is applied here as well)
        rename(id, name) { const e = entries.get(id); if (e) { e.def.name = name; emit('change'); } call('rename', id, name); },
        setParams(id, params) {
            const e = entries.get(id);
            if (e) { Object.assign(e.def.params, params); e.def.modified = true; emit('update', { id }); }
            call('setParams', id, params);
        },
        setOutputParams: (id, params) => call('setOutputParams', id, params),
        // the node editor's graph (shown at once, the engine records the undo step)
        setGraph(id, graph, mergeKey) {
            const e = entries.get(id);
            if (e) e.def.graph = graph;
            call('setGraph', id, graph, mergeKey);
        },
        setType: (id, type) => call('setType', id, type),
        remove(id) {
            if (manager.usage(id) > 0 || !entries.has(id)) return false;
            entries.delete(id);
            emit('change');
            call('remove', id);
            return true;
        },
        create(def) {
            const full = { name: t('materials.defaultNames.material'), source: 'custom', libraryId: null, graph: null, render: null, origin: null, modified: false, ...def, id: newId() };
            full.params = { ...def.params };
            return added(full, () => call('create', full));
        },
        duplicate(id) {
            const src = entries.get(id);
            if (!src) return null;
            const name = t('materials.defaultNames.copy', { name: src.def.name });
            const def = { ...structuredClone(src.def), id: newId(), name, source: 'custom', libraryId: null };
            return added(def, () => call('duplicate', id, def.id, name));
        },
        fromLibrary(libraryId) {
            for (const e of entries.values()) if (e.def.libraryId === libraryId && !e.def.modified) return e;
            const preset = MATERIAL_PRESETS.find(p => p.libraryId === libraryId);
            if (!preset) return null;
            const def = { id: newId(), name: presetName(libraryId), source: 'library', libraryId, params: structuredClone(preset.params), graph: preset.graph ? structuredClone(preset.graph) : null, render: null, modified: false };
            return added(def, () => call('fromLibrary', libraryId, def.id));
        },
        fromJSON(json) { call('fromJSON', json); return []; },
    });
    Object.defineProperty(manager, 'list', { get: () => [...entries.values()] });
    function emit(type, detail) { manager.dispatchEvent(new CustomEvent(type, { detail })); }
    function added(def, send) {
        const entry = { def };
        entries.set(def.id, entry);
        send();
        emit('change');
        return entry;
    }
    // the engine's state, then its events (with their details) in their order
    function apply(msg) {
        entries.clear();
        for (const def of msg.defs) entries.set(def.id, { def });
        usage = new Map(msg.usage);
        if (msg.events) for (const e of msg.events) emit(e.type, e.detail ?? undefined);
        else emit(msg.kind === 'update' ? 'update' : 'change');
    }

    // previews: descriptions made here (from the mirrored descriptions), rendered by the engine, images as object URLs
    const images = new Map();   // key → object URL | null (failed)
    const stale = new Set();
    let active = null, checker = state?.checker ?? true;
    const thumbs = Object.assign(new EventTarget(), {
        request() {}, has: key => images.has(key) && !stale.has(key), url: key => images.get(key) ?? null,
    });
    const descriptions = createMaterialPreviews(thumbs, manager, null);
    const previews = {
        library: descriptions.library,
        scene: descriptions.scene,
        request: d => link.call('previews.request', d).catch(() => {}),
        has: key => thumbs.has(key),
        url: key => thumbs.url(key),
        get active() { return active; },
        busy: false,
        get checker() { return checker; },
        setChecker: on => link.call('previews.setChecker', on).catch(() => {}),
        reload: () => link.call('previews.reload').catch(() => {}),
        cancel: (group, key) => link.call('previews.cancel', group, key).catch(() => {}),
        addEventListener: (type, fn) => thumbs.addEventListener(type, fn),
        removeEventListener: (type, fn) => thumbs.removeEventListener(type, fn),
    };
    function thumbsMessage(m) {
        if (m.start) { active = m.start; thumbs.dispatchEvent(new CustomEvent('start', { detail: { key: m.start } })); return; }
        if (m.reload) {
            checker = m.checker;
            for (const key of images.keys()) stale.add(key);
            thumbs.dispatchEvent(new CustomEvent('reload'));
            return;
        }
        if (m.ready) {
            const old = images.get(m.ready);
            if (old) URL.revokeObjectURL(old);
            const url = m.bytes ? URL.createObjectURL(new Blob([m.bytes])) : null;
            images.set(m.ready, url);
            stale.delete(m.ready);
            if (active === m.ready) active = null;
            thumbs.dispatchEvent(new CustomEvent('ready', { detail: { key: m.ready, url } }));
        }
    }
    if (state) apply({ ...state, kind: 'change' });
    return { manager, previews, apply, thumbsMessage };
}
