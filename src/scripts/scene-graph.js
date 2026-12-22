// Scene graph: the scene tree (engine/scene-tree.js – entries with their scene objects, visibility, locks, deleted
// parts, selection) and its view (ui/scene-graph-view.js – rows, expanding, clicks, hover). The view only sees plain
// row data and keys; a remote engine would answer the same row and command calls (notes/render-split.md). Same interface
// as before for viewer.js, scene-state.js and host-api.js.
//   handlers: onVisibility(entries), onSelect(entry|null), onHover(entry|null), onActivate(entry) (double click),
//             onVisibilityEdit(before, after) (Map key -> visible; undo), onWarn(entry) (⚠), onSkeleton(entry)
import { SceneTree } from './engine/scene-tree.js';
import { SceneGraphView } from './ui/scene-graph-view.js';

const noop = () => {};

export class SceneGraph {
    /**
     * @param {HTMLElement} root  container with [data-tree-list], [data-tree-count]
     * @param {object} handlers
     */
    constructor(root, { onVisibility, onSelect, onHover, onActivate, onVisibilityEdit, onWarn, onSkeleton } = {}) {
        const tree = this._tree = new SceneTree({ onVisibility, onSelect, onHover, onVisibilityEdit });
        const entry = key => tree.byKey.get(key) ?? null;
        const onEntry = fn => key => { const e = entry(key); if (e) fn(e); };
        this._view = new SceneGraphView(root, {
            rows: expanded => tree.rows(expanded),
            visible: (key, on) => tree.setRowVisible(key, on),
            select: onEntry(e => tree.select(e === tree.selected ? null : e, { reveal: false })),
            toggleSelect: onEntry(e => tree.toggleSelect(e)),
            activate: onEntry(e => { tree.select(e, { reveal: false }); (onActivate || noop)(e); }),
            warn: onEntry(e => (onWarn || noop)(e)),        // click on ⚠ (missing files)
            skeleton: onEntry(e => (onSkeleton || noop)(e)),   // click on the skeleton marker (show/hide the bones)
            hover: key => tree.onHover(key === null ? null : entry(key)),
        });
        tree.view = this._view;
    }

    // state of the tree (read by viewer.js, scene-state.js, host-api.js)
    get tree() { return this._tree.tree; }
    get byKey() { return this._tree.byKey; }
    get selected() { return this._tree.selected; }
    get marked() { return this._tree.marked; }
    get hiddenModel() { return this._tree.hiddenModel; }
    get lockedModel() { return this._tree.lockedModel; }
    get modelParts() { return this._tree.modelParts; }
    get deleted() { return this._tree.deleted; }
    set deleted(keys) { this._tree.deleted = keys; }
    // what the view has expanded
    get expanded() { return this._view.expanded; }
    /** the view (a remote UI mirrors its calls and answers its commands – remote/engine-host.js) */
    get view() { return this._view; }

    setContent(...args) { return this._tree.setContent(...args); }
    isVisible(entry) { return this._tree.isVisible(entry); }
    setVisible(entry, visible) { return this._tree.setVisible(entry, visible); }
    applyVisibility(states) { return this._tree.applyVisibility(states); }
    setHiddenModel(keys) { return this._tree.setHiddenModel(keys); }
    isLocked(entry) { return this._tree.isLocked(entry); }
    setLocked(entries, locked) { return this._tree.setLocked(entries, locked); }
    applyLocks(states) { return this._tree.applyLocks(states); }
    setLockedModel(keys) { return this._tree.setLockedModel(keys); }
    entryForObject(object, opts) { return this._tree.entryForObject(object, opts); }
    select(entry, opts) { return this._tree.select(entry, opts); }
    selectObjects(objects, name) { return this._tree.selectObjects(objects, name); }
    selectAllParts() { return this._tree.selectAllParts(); }
    selectMeshes(meshes, name) { return this._tree.selectMeshes(meshes, name); }
    toggleSelect(entry) { return this._tree.toggleSelect(entry); }
    inSelection(entry) { return this._tree.inSelection(entry); }
    /** entry of the row an element belongs to (drops onto rows) */
    entryAt(el) {
        const key = this._view.keyAt(el);
        return key === null ? null : this._tree.byKey.get(key) || null;
    }
    /** draw the rows again (entries changed from outside: names, flags, the active camera …) */
    render() { this._view.render(); }
}
