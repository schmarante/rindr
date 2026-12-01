// Scene tree (engine): model (assemblies/parts), lights, environment (HDRI) and camera as entries – visibility, locks,
// deleted parts, selection. Holds the scene objects behind the entries; what a view shows comes out as plain row data
// (rows) – the Scene Graph view (ui/scene-graph-view.js) only draws them and sends commands back.
//  - Multi-selection (model parts): Shift+click adds/removes (toggleSelect), additionally selectObjects() (e.g. all
//    meshes of a material) -> entry kind 'selection'.
//  - Visibility: switching off hides the entry including its children, switching on shows it again including its
//    children (and its ancestors too, siblings stay off). Partially visible ("–"): a click switches everything below on.
//  - Surface groups: solids with several face colours (one mesh per colour) get a sub-entry per mesh (kind 'surface') –
//    individually selectable, hideable and a target for materials. A click into the 3D view still finds the part
//    (entryForObject), sub-surfaces only on request.
//
// Entry: { key, name, kind, object?, children, parts?, toggle?: { get(), set(v) } }
//   kind: 'model' | 'node' | 'surface' | 'light' | 'environment' | 'camera' | 'folder'
//   Without "toggle", object.visible is switched; entries with neither have no checkbox.
// The view it reports to (this.view): render(), prepare({ reset, topKeys, count }), expand(keys), scrollTo(key),
// clearHover().
import { t } from '../i18n.js';

// kinds with their own properties panel (arrow on the right of the row)
const SETTINGS_KINDS = new Set(['environment', 'light', 'camera', 'slicer', 'view']);

export class SceneTree {
    /**
     * @param {object} handlers
     *   onVisibility(entries)  visibility changed (affected entries)
     *   onSelect(entry|null)   selection changed
     *   onHover(entry|null)    mouse-over changed
     *   onVisibilityEdit(before, after)  visibility changed by the user (Map key -> visible; undo)
     */
    constructor({ onVisibility, onSelect, onHover, onVisibilityEdit } = {}) {
        this.onVisibility = onVisibility || (() => {});
        this.onSelect = onSelect || (() => {});
        this.onHover = onHover || (() => {});
        this.onVisibilityEdit = onVisibilityEdit || (() => {});
        this.view = null;
        this.tree = [];
        this.byKey = new Map();
        this.byObject = new Map();
        this.bySurface = new Map();   // mesh -> sub-surface entry
        this.hiddenModel = new Set();   // hidden model nodes/sub-surfaces (survive re-tessellation)
        // locked model nodes ('model', 'n<i>' – with the prefix of additional models): no moving, no materials dropped
        // onto them. Set on a node it is written to everything below (like visibility), a part below can be unlocked
        // again; the state lives as userData.locked on every node group (and the model root) – see setLocked
        this.lockedModel = new Set();
        this._groupKey = new Map();     // node group / model root -> its key (all groups, also collapsed ones)
        this.deleted = new Set();       // deleted nodes/sub-surfaces (Del): invisible and not in the tree
        this.modelKey = null;
        this.selected = null;
        this.marked = new Set();   // rows of a multi-selection (selectMeshes)
        this._reset = false;       // the main model's structure changed (the view forgets what it had expanded)
    }

    /**
     * @param {object[]} sceneEntries  environment, lights, camera, section
     * @param {object|null} model  main model ({ name, importNodes, groups, partCounts, root })
     * @param {object[]} extras  additionally loaded models (same shape + id) – keys prefixed with 'x<id>:'
     */
    setContent(sceneEntries, model, extras = [], missing = []) {
        const entries = [];
        this._groupKey = new Map();   // filled by _buildModel (the groups of this content)
        this._reset = false;
        if (model) entries.push(this._buildModel(model));
        for (const x of extras) entries.push(this._buildModel(x, `x${x.id}:`));
        // models of an opened scene whose files are missing: placeholders (click → asset window)
        missing.forEach((name, i) => entries.push({ key: 'missing-' + i, kind: 'missing', name, index: i, children: [] }));
        entries.push(...sceneEntries);
        this.tree = entries;
        this.byKey.clear();
        this.byObject.clear();
        this.bySurface.clear();
        const index = (e, parent, depth) => {
            e.parent = parent;
            e.depth = depth;
            e.children ||= [];
            this.byKey.set(e.key, e);
            if (e.kind === 'surface') this.bySurface.set(e.object, e);
            else if (e.object) this.byObject.set(e.object, e);
            e.children.forEach(c => index(c, e, depth + 1));
        };
        entries.forEach(e => index(e, null, 0));
        // keep the selection if the entry still exists
        if (this.selected) this.selected = this.byKey.get(this.selected.key) || null;
        this.marked.clear();
        this.view.clearHover();
        const parts = entries.filter(e => e.kind === 'model').reduce((sum, e) => sum + e.parts, 0);
        this.view.prepare({ reset: this._reset, topKeys: entries.map(e => e.key), count: model || extras.length ? t('sceneGraph.solids', { count: parts }) : '' });
        this.view.render();
        this.onSelect(this.selected);   // objects may be new (e.g. after re-tessellation)
        this.onHover(null);
    }

    // Model tree from the import nodes: omit empty branches, collapse chains of equally named nodes
    // without their own solids (e.g. product -> representation -> representation)
    _buildModel({ name, importNodes, groups, partCounts, root, id, warn, morphs, bones, skeletonShown }, prefix = '') {
        const key = importNodes.map(n => n.parent + ':' + n.name).join('|');
        // the main model resets hidden/expanded state when its structure changes (new model)
        if (!prefix && key !== this.modelKey) {
            this.hiddenModel.clear();
            this.lockedModel = new Set([...this.lockedModel].filter(k => /^x\d+:/.test(k)));   // additional models keep theirs
            this.deleted.clear();
            this._reset = true;
            this.modelKey = key;
        }
        // lock state onto every node group (re-tessellation builds new groups)
        groups.forEach((g, i) => { if (!g) return; this._groupKey.set(g, prefix + 'n' + i); g.userData.locked = this.lockedModel.has(prefix + 'n' + i); });
        this._groupKey.set(root, prefix + 'model');
        root.userData.locked = this.lockedModel.has(prefix + 'model');
        const kids = importNodes.map(() => []);
        const roots = [];
        importNodes.forEach((n, i) => (n.parent >= 0 ? kids[n.parent] : roots).push(i));
        const total = new Array(importNodes.length).fill(0);
        for (let i = importNodes.length - 1; i >= 0; i--) {   // children have larger indices
            total[i] += partCounts[i] || 0;
            const p = importNodes[i].parent;
            if (p >= 0) total[p] += total[i];
        }
        const build = i => {
            while (!partCounts[i] && kids[i].filter(k => total[k] > 0).length === 1) {
                const only = kids[i].find(k => total[k] > 0);
                if (importNodes[only].name !== importNodes[i].name && importNodes[i].name) break;
                i = only;
            }
            // deleted (Del): invisible, not in the tree
            if (this.deleted.has(prefix + 'n' + i)) {
                groups[i].visible = false;
                return null;
            }
            const nodes = kids[i].filter(k => total[k] > 0).map(build).filter(Boolean);
            const entry = {
                key: prefix + 'n' + i,
                extra: id,   // additionally loaded model (undefined = main model)
                name: importNodes[i].name || t('sceneGraph.unnamed'),
                kind: 'node',
                object: groups[i],
                parts: (partCounts[i] || 0) + nodes.reduce((s, c) => s + c.parts, 0),
                children: [...nodes, ...this._surfaces(groups[i])],
            };
            groups[i].visible = !this.hiddenModel.has(entry.key);
            return entry.parts > 0 || entry.children.length ? entry : (groups[i].visible = false, null);
        };
        // a single top node named like the model without parts of its own (the importer's file root, e.g. USD) only
        // repeats the model row: its children go directly below the model (display only – node keys stay)
        let tops = roots.filter(r => total[r] > 0);
        const modelName = (name || '').replace(/\.[^.]+$/, '').toLowerCase();
        while (tops.length === 1 && !partCounts[tops[0]] && modelName && (importNodes[tops[0]].name || '').toLowerCase() === modelName) {
            tops = kids[tops[0]].filter(k => total[k] > 0);
        }
        const children = tops.map(build).filter(Boolean);
        const parts = children.reduce((s, c) => s + c.parts, 0);
        if (!prefix) this.modelParts = parts;
        root.visible = !this.hiddenModel.has(prefix + 'model');
        return { key: prefix + 'model', name: name || t('sceneGraph.model'), kind: 'model', object: root, parts, children, extra: id, warn, morphs, bones, skeletonShown };
    }

    // Sub-surfaces of the solids of a part group: only solids (instances) with several meshes.
    // Name "surface group n" per solid (with several solids prefixed by the solid name), material next to it.
    _surfaces(group) {
        const byInstance = new Map();
        for (const c of group.children) {
            if (!c.isMesh || c.userData.cadAnnotation) continue;   // lines/texts of drawings are no surfaces
            const k = c.userData.instance ?? c.uuid;
            if (!byInstance.has(k)) byInstance.set(k, []);
            byInstance.get(k).push(c);
        }
        const several = byInstance.size > 1;
        const out = [];
        for (const meshes of byInstance.values()) {
            if (meshes.length < 2) continue;
            for (const [n, mesh] of meshes.entries()) {
                const key = 's' + (mesh.userData.key ?? mesh.uuid);
                if (this.deleted.has(key)) { mesh.visible = false; continue; }
                mesh.visible = !this.hiddenModel.has(key);
                out.push({
                    key,
                    kind: 'surface',
                    object: mesh,
                    name: several && mesh.name ? t('sceneGraph.surfaceGroupOf', { solid: mesh.name, n: n + 1 }) : t('sceneGraph.surfaceGroup', { n: n + 1 }),
                    children: [],
                });
            }
        }
        return out;
    }

    // --- Visibility ---

    isVisible(entry) {
        if (entry.toggle) return entry.toggle.get();
        return entry.object ? entry.object.visible : true;
    }

    hasToggle(entry) {
        return !!(entry.toggle || (entry.object && entry.kind !== 'camera'));
    }

    _setOwnVisible(entry, visible) {
        if (entry.toggle) entry.toggle.set(visible);
        else if (entry.object) entry.object.visible = visible;
        if (entry.kind === 'node' || entry.kind === 'model' || entry.kind === 'surface') {
            if (visible) this.hiddenModel.delete(entry.key); else this.hiddenModel.add(entry.key);
        }
    }

    /** Set the visibility of one entry or several (multi-selection, one undo step) */
    setVisible(entry, visible) {
        const entries = Array.isArray(entry) ? entry : [entry];
        const changed = [];
        const before = new Map();
        const set = (e, v) => {
            if (!before.has(e.key)) before.set(e.key, this.isVisible(e));
            this._setOwnVisible(e, v);
            changed.push(e);
        };
        const apply = e => {
            if (this.hasToggle(e)) set(e, visible);
            e.children.forEach(apply);
        };
        entries.forEach(apply);
        if (visible) {
            for (const e of entries) {
                for (let p = e.parent; p; p = p.parent) {
                    if (this.hasToggle(p) && !this.isVisible(p)) set(p, true);
                }
            }
        }
        this.view.render();
        this.onVisibility(changed);
        // only remember entries that actually changed
        for (const [key, v] of before) if (v === visible) before.delete(key);
        if (before.size) this.onVisibilityEdit(before, new Map([...before.keys()].map(k => [k, visible])));
    }

    /** The checkbox of a row: partially visible -> all on, otherwise toggle; the checkbox of a marked row of the
     *  multi-selection switches all marked rows the same way */
    setRowVisible(key, visible) {
        const entry = this.byKey.get(key);
        if (entry) this.setVisible(this.marked.has(entry) ? [...this.marked] : entry, visible);
    }

    /** Set the visibility of individual entries (undo), states: Map key -> visible */
    applyVisibility(states) {
        const changed = [];
        for (const [key, v] of states) {
            const e = this.byKey.get(key);
            if (!e || !this.hasToggle(e)) continue;
            this._setOwnVisible(e, v);
            changed.push(e);
        }
        this.view.render();
        if (changed.length) this.onVisibility(changed);
    }

    /** Set hidden model nodes (scene state), keys as in hiddenModel ('model', 'n<i>', 's<mesh key>') */
    setHiddenModel(keys) {
        this.hiddenModel = new Set(keys);
        const changed = [];
        for (const [key, e] of this.byKey) {
            if ((e.kind !== 'node' && e.kind !== 'model' && e.kind !== 'surface') || !e.object) continue;
            e.object.visible = !this.hiddenModel.has(key);
            changed.push(e);
        }
        this.view.render();
        this.onVisibility(changed);
    }

    // --- Locking ---

    /** Locked part / model (no moving, no materials dropped onto it) */
    isLocked(entry) {
        return !!((entry?.kind === 'node' || entry?.kind === 'model') && entry.object?.userData.locked);
    }

    /**
     * Lock or unlock entries – written to everything below them (like visibility; a part below can be unlocked again).
     * Returns the previous states of the changed node keys (Map key -> locked) for undo.
     */
    setLocked(entries, locked) {
        const before = new Map();
        for (const entry of Array.isArray(entries) ? entries : [entries]) {
            if (entry?.kind !== 'node' && entry?.kind !== 'model') continue;
            entry.object?.traverse(o => {
                const key = this._groupKey.get(o);
                if (key === undefined) return;
                if (!before.has(key)) before.set(key, !!o.userData.locked);
                o.userData.locked = locked;
                if (locked) this.lockedModel.add(key); else this.lockedModel.delete(key);
            });
        }
        for (const [key, v] of before) if (v === locked) before.delete(key);
        this.view.render();
        return before;
    }

    /** Lock states of individual node keys (undo, scene state): Map key -> locked */
    applyLocks(states) {
        const byKey = new Map([...this._groupKey].map(([o, k]) => [k, o]));
        for (const [key, v] of states) {
            const o = byKey.get(key);
            if (o) o.userData.locked = v;
            if (v) this.lockedModel.add(key); else this.lockedModel.delete(key);
        }
        this.view.render();
    }

    /** Locked model nodes (scene state), keys as in lockedModel */
    setLockedModel(keys) {
        this.lockedModel = new Set(keys);
        for (const [o, key] of this._groupKey) o.userData.locked = this.lockedModel.has(key);
        this.view.render();
    }

    // State of a checkbox: 'on' | 'off' | 'mixed'
    _state(entry, cache) {
        if (cache.has(entry)) return cache.get(entry);
        let state = this.isVisible(entry) ? 'on' : 'off';
        if (state === 'on' && entry.children.some(c => this.hasToggle(c) && this._state(c, cache) !== 'on')) state = 'mixed';
        cache.set(entry, state);
        return state;
    }

    // --- Selection ---

    /** Entry for a scene object (mesh -> nearest ancestor with an entry); surfaces: prefer the sub-surface */
    entryForObject(object, { surfaces = false } = {}) {
        if (surfaces && this.bySurface.has(object)) return this.bySurface.get(object);
        for (let o = object; o; o = o.parent) {
            const e = this.byObject.get(o);
            if (e) return e;
        }
        return null;
    }

    select(entry, { reveal = true } = {}) {
        if (entry === this.selected) return;
        this.selected = entry;
        if (entry?.kind !== 'selection') this.marked.clear();
        if (entry && reveal) this.view.expand(parentKeys(entry));
        this.view.render();
        if (entry && reveal) this.view.scrollTo(entry.key);
        this.onSelect(entry);
    }

    /**
     * Multi-selection of model objects (groups of parts or individual meshes, e.g. all with a
     * material). The selection is a dedicated entry (kind 'selection') whose object only
     * traverses these objects (traverse; members, meshes) – assigning, highlighting and framing
     * thus act exactly on them; the corresponding rows are marked.
     * A single part is selected normally.
     */
    selectObjects(objects, name) {
        // omit duplicates and objects contained in others
        objects = [...new Set(objects)];
        objects = objects.filter(o => !objects.some(other => other !== o && isAncestor(other, o)));
        if (!objects.length) return this.select(null);
        const own = o => { const e = this.entryForObject(o, { surfaces: true }); return e?.object === o ? e : null; };
        if (objects.length === 1 && own(objects[0])) return this.select(own(objects[0]), { reveal: false });
        const meshes = [];
        objects.forEach(o => o.traverse(c => { if (c.isMesh) meshes.push(c); }));
        const rows = new Set(objects.map(o => this.entryForObject(o, { surfaces: true })).filter(Boolean));
        const object = {
            isMeshSet: true,
            members: objects,
            meshes,
            traverse: fn => objects.forEach(o => o.traverse(fn)),
        };
        const entry = { key: 'selection', kind: 'selection', name: name || t('sceneGraph.selectionParts', { count: rows.size }), object, parts: rows.size, groups: meshes.length, children: [] };
        this.selected = null;
        this.marked = rows;
        for (const row of rows) this.view.expand(parentKeys(row));
        this.select(entry, { reveal: false });
        const first = this.tree.length && [...rows][0];
        if (first) this.view.scrollTo(first.key);
    }

    /** Ctrl+A: all visible parts (leaf entries or entries with their own meshes) */
    selectAllParts() {
        const shown = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
        const objects = [];
        for (const e of this.byKey.values()) {
            if (e.kind !== 'node' || !e.object || !shown(e.object)) continue;
            if (!e.children.length || e.object.children.some(c => c.isMesh)) objects.push(e.object);
        }
        this.selectObjects(objects, t('sceneGraph.allParts', { count: objects.length }));
    }

    selectMeshes(meshes, name) {
        this.selectObjects(meshes, name);
    }

    /** Shift+click: add a model entry to the selection or remove it */
    toggleSelect(entry) {
        const isPart = e => e && (e.kind === 'node' || e.kind === 'model' || e.kind === 'surface');
        const cur = this.selected;
        // saved camera views: own multi-selection (kind 'views', e.g. to delete several)
        if (entry?.kind === 'view') {
            const views = cur?.kind === 'views' ? [...cur.entries] : cur?.kind === 'view' ? [cur] : [];
            const next = views.includes(entry) ? views.filter(v => v !== entry) : [...views, entry];
            if (next.length <= 1) return this.select(next[0] || null, { reveal: false });
            const sel = { kind: 'views', key: 'views', entries: next, children: [], name: t('sceneGraph.views', { count: next.length }) };
            this.selected = sel;
            this.marked = new Set(next);
            this.view.render();
            this.onSelect(sel);
            return;
        }
        if (!isPart(entry) || !(isPart(cur) || cur?.kind === 'selection')) return this.select(entry, { reveal: false });
        let members = cur.kind === 'selection' ? [...cur.object.members] : [cur.object];
        const obj = entry.object;
        if (members.includes(obj)) members = members.filter(m => m !== obj);
        else if (members.some(m => isAncestor(m, obj))) return;   // already inside a selected assembly
        else members = members.filter(m => !isAncestor(obj, m)).concat(obj);
        this.selectObjects(members);
    }

    /** Does the entry (or a parent group) belong to the current multi-selection? */
    inSelection(entry) {
        const sel = this.selected;
        if (sel?.kind !== 'selection' || !entry) return false;
        return this.marked.has(entry) || sel.object.members.some(m => isAncestor(m, entry.object));
    }

    // --- Rows for a view ---

    /**
     * The rows a view shows: the tree with the children of the expanded keys – plain data, no scene objects.
     * Row: { key, depth, name, kind, hasChildren, toggle, state, selected, active, unsaved, instanceOf, locked, morphs,
     *        bones, skeletonShown, warn, swatch, material, settings, parts }
     */
    rows(expanded) {
        const cache = new Map();
        const out = [];
        const add = entry => {
            out.push(this._rowData(entry, cache));
            if (expanded.has(entry.key)) entry.children.forEach(add);
        };
        this.tree.forEach(add);
        return out;
    }

    _rowData(entry, cache) {
        const toggle = this.hasToggle(entry);
        const surface = entry.kind === 'surface';
        const m = surface ? entry.object.material : null;   // flat materials carry their colour as emission (toon.js)
        const instance = entry.kind === 'node' && entry.object?.userData.instanceOf && !entry.object.userData.unique;
        return {
            key: entry.key,
            depth: entry.depth,
            name: entry.name,
            kind: entry.kind,
            hasChildren: entry.children.length > 0,
            toggle,
            state: toggle ? this._state(entry, cache) : 'on',
            selected: entry === this.selected || this.marked.has(entry),
            active: !!entry.active,
            unsaved: !!entry.unsaved,
            instanceOf: instance ? entry.object.userData.instanceOf.name || t('sceneGraph.unnamed') : null,
            locked: this.isLocked(entry),
            morphs: entry.morphs || 0,
            bones: entry.bones || 0,
            skeletonShown: !!entry.skeletonShown,
            warn: entry.warn || 0,
            swatch: surface ? '#' + ((m.flat ? m.emissive : m.color)?.getHexString() ?? '808080') : null,
            material: surface ? m.name || '' : null,
            settings: SETTINGS_KINDS.has(entry.kind),
            parts: entry.parts || 0,
        };
    }
}

// keys of an entry's ancestors (a view expands them to show its row)
function parentKeys(entry) {
    const keys = [];
    for (let p = entry.parent; p; p = p.parent) keys.push(p.key);
    return keys;
}

// a is b or an ancestor of b
function isAncestor(a, b) {
    for (let o = b; o; o = o.parent) if (o === a) return true;
    return false;
}
