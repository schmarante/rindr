// Material previews (engine side, notes/render-split.md stage 2): the sphere images of the material panel. The panel asks
// for an image by a plain description – a library preset or a scene material by its id – and gets an image URL (events
// of material-thumbs.js); which material is rendered (built from the preset, the scene's own instance, a node graph
// baked first) is decided here. A remote engine answers the same calls and sends the images.
//   library(libraryId) / scene(id) → { kind, id, key, group, persist, dispose } (scene materials not changed from their
//     preset share its image)
//   request(description)   render it (newest per group wins; size: other output pixels)
//   has(key), url(key), active, busy, checker, setChecker(on), reload(), cancel(group, key), add/removeEventListener
//     – as in material-thumbs.js
import { buildMaterial } from '../material-manager.js';
import { thumbKey } from '../material-thumb-key.js';
import { shadingGraph } from '../material-graph.js';
import { MATERIAL_PRESETS, loadLibraryPresets } from '../material-presets.js';
import { libraryMaps } from '../material-libraries.js';

/**
 * @param {import('../material-thumbs.js').MaterialThumbs} thumbs  renders the images
 * @param {import('../material-manager.js').MaterialManager} manager
 * @param {object} [graphApplier]  bakes node graphs (graph-apply.js)
 */
export function createMaterialPreviews(thumbs, manager, graphApplier = null) {
    const preset = libraryId => MATERIAL_PRESETS.find(p => p.libraryId === libraryId) ?? null;

    // library preset: stored per browser; a preset with a node graph is baked first (preview tiling: one tile across the
    // sphere), its maps are freed with the material
    function library(libraryId) {
        const p = preset(libraryId);
        // an own library's material: its pictures belong to the image (library, revision, material in the key)
        const own = p.custom ? { lib: `${p.custom.library}@${p.custom.revision}/${p.custom.material}`, maps: Object.keys(p.custom.maps || {}) } : {};
        return {
            kind: 'library', id: libraryId,
            key: thumbKey(p.graph ? { params: p.params, graph: p.graph, ...own } : { params: p.params, ...own }),
            group: `lib:${libraryId}`, persist: true, dispose: true,
        };
    }

    // scene material: the instance in the scene (node graph, textures); memory only, key unique to the material. An
    // unchanged copy of a preset shares the preset's image
    function scene(id) {
        const { def } = manager.get(id);
        const p = def.libraryId && !def.modified && preset(def.libraryId);
        if (p) return { ...library(def.libraryId), kind: 'scene', id, group: id, dispose: false };
        return {
            kind: 'scene', id,
            key: thumbKey({ id: def.id, params: def.params, graph: shadingGraph(def.graph), maps: Object.keys(def.render?.maps || {}) }),
            group: id, persist: false, dispose: false,
        };
    }

    // what to render for a description: the material (async – baked first) and what frees it afterwards
    function source(d) {
        if (d.kind === 'scene') {
            const entry = manager.get(d.id);
            // rendered once the maps of its node graph are baked (graph-apply.js settled) – otherwise the image showed
            // the previous maps under the new key
            return { material: async () => { await graphApplier?.settled(d.id); return entry.material; }, release: null };
        }
        return {
            material: async () => {
                // a category this page's panel never showed (a remote UI shows the library – its presets are loaded
                // there): loaded here first; otherwise the image was an empty sphere (wood, crystal glass …)
                const p = preset(d.id) ?? (await loadLibraryPresets(), preset(d.id));
                if (!p) throw new Error(`no library material ${d.id}`);
                const material = buildMaterial(p.params);
                if (p.graph && graphApplier) {
                    const maps = p.custom?.maps ? await libraryMaps(p.libraryId) : null;
                    await graphApplier.applyNow({ material, preview: true, def: { id: `thumb:${p.libraryId}`, params: p.params, graph: p.graph, render: maps ? { maps } : undefined } });
                }
                return material;
            },
            release: material => graphApplier?.release(material),
        };
    }

    return {
        library,
        scene,
        request(d) {
            const { material, release } = source(d);
            thumbs.request(d.key, d.group, material, { persist: d.persist, dispose: d.dispose, release, size: d.size });
        },
        has: key => thumbs.has(key),
        url: key => thumbs.url(key),
        get active() { return thumbs.active; },
        get busy() { return thumbs.busy; },
        get checker() { return thumbs.checker; },
        setChecker: on => thumbs.setChecker(on),
        reload: () => thumbs.reload(),
        cancel: (group, key) => thumbs.cancel(group, key),
        addEventListener: (type, fn) => thumbs.addEventListener(type, fn),
        removeEventListener: (type, fn) => thumbs.removeEventListener(type, fn),
    };
}
