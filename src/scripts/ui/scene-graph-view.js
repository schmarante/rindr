// Scene Graph view (UI): draws the rows the scene tree reports (engine/scene-tree.js rows – plain data) and turns clicks
// into commands by key. Keeps what is only the view's: which entries are expanded, the row under the mouse, double
// clicks. Children are only rendered when expanded (large models: tens of thousands of nodes).
//   new SceneGraphView(root, { rows(expanded) (rows or a Promise of them), visible(key, on), select(key), toggleSelect(key), activate(key), warn(key),
//                              skeleton(key), hover(key|null) })
//   root: container with [data-tree-list], [data-tree-count]
import { t } from '../i18n.js';
import { icon } from '../icons.js';

const CHEVRON = icon('caret-right', 'size-3');
const ICONS = {
    light: icon('light', 'size-3 text-amber-300'),
    environment: icon('globe', 'size-3 text-sky-300'),
    camera: icon('camera', 'size-3 text-white/60'),
    slicer: icon('slicer', 'size-3 text-orange-300'),
    view: icon('camera', 'size-3 text-sky-300'),
    // instance of another part (duplicate.js – Shift + gizmo drag), linked: two overlapping squares
    instance: icon('instance', 'size-3'),
    // locked part (no moving, no materials dropped onto it) – lock toggle in its properties
    locked: icon('lock', 'size-3'),
    morphs: icon('morphs', 'size-3.5'),
    skeleton: icon('skeleton', 'size-3.5'),
    missing: icon('missing', 'size-3 text-amber-300'),
    model: icon('model', 'size-3 text-white/60'),
};

export class SceneGraphView {
    constructor(root, commands) {
        this.root = root;
        this.list = root.querySelector('[data-tree-list]');
        this.countEl = root.querySelector('[data-tree-count]');
        this.commands = commands;
        this.expanded = new Set();
        this.hovered = null;   // key of the row under the mouse
        this._lastClick = { key: null, time: 0 };
        this._hasChildren = new Map();   // key -> has children (rows drawn last)
        this.list.addEventListener('click', e => this._onClick(e));
        this.list.addEventListener('mouseover', e => this._setHover(this.keyAt(e.target)));
        this.list.addEventListener('mouseleave', () => this._setHover(null));
    }

    /** new content: a new model forgets what was expanded; nothing expanded → the top entries open; the count */
    prepare({ reset, topKeys, count }) {
        if (reset) this.expanded.clear();
        if (this.expanded.size === 0) topKeys.forEach(k => this.expanded.add(k));
        this.countEl.textContent = count;
        this.root.hidden = false;
    }

    /** keys expanded (the ancestors of an entry selected from elsewhere: its row is shown) */
    expand(keys) {
        for (const k of keys) this.expanded.add(k);
    }

    scrollTo(key) {
        this.list.querySelector(`[data-key="${key}"]`)?.scrollIntoView({ block: 'nearest' });
    }

    clearHover() {
        this.hovered = null;
    }

    /** key of the row an element belongs to (drops onto rows) */
    keyAt(el) {
        return el?.closest?.('[data-key]')?.dataset.key ?? null;
    }

    _setHover(key) {
        if (key === this.hovered) return;
        this.hovered = key;
        this.commands.hover(key);
    }

    /** draw the rows anew – rows(expanded) gives them at once (engine here) or as a Promise (a remote engine) */
    render() {
        const rows = this.commands.rows(this.expanded);
        if (typeof rows?.then === 'function') rows.then(r => this._draw(r)).catch(err => console.warn('[Scene Graph] rows:', err.message));
        else this._draw(rows);
    }

    _draw(rows) {
        const frag = document.createDocumentFragment();
        this._hasChildren.clear();
        for (const row of rows) {
            this._hasChildren.set(row.key, row.hasChildren);
            frag.appendChild(this._row(row));
        }
        const scroll = this.list.scrollTop;
        this.list.replaceChildren(frag);
        this.list.scrollTop = scroll;
    }

    _row(r) {
        const row = document.createElement('div');
        row.className = 'flex items-center gap-1 rounded py-0.5 pr-2 ' + (r.selected ? 'bg-sky-500/30' : 'hover:bg-white/10');
        row.style.paddingLeft = `${r.depth * 12 + 4}px`;
        row.dataset.key = r.key;
        row.dataset.state = r.state;

        const exp = document.createElement('button');
        exp.dataset.action = 'expand';
        exp.className = 'flex size-4 shrink-0 items-center justify-center text-white/50 hover:text-white';
        if (r.hasChildren) {
            exp.innerHTML = CHEVRON;
            if (this.expanded.has(r.key)) exp.firstChild.classList.add('rotate-90');
        } else exp.disabled = true;
        row.append(exp);

        if (r.toggle) {
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.dataset.action = 'visible';
            box.className = 'size-3.5 shrink-0 cursor-pointer accent-sky-400';
            box.checked = r.state !== 'off';
            box.indeterminate = r.state === 'mixed';
            box.title = t('sceneGraph.visible');
            row.append(box);
        }
        // entries without a visibility checkbox (camera, saved views): no placeholder – icon and name
        // move left, flush with the checkboxes of the other rows

        if (ICONS[r.kind]) {
            const icon = document.createElement('span');
            icon.className = 'flex shrink-0 items-center';
            icon.innerHTML = ICONS[r.kind];
            row.append(icon);
        }

        if (r.kind === 'surface') {
            const swatch = document.createElement('span');
            swatch.className = 'size-2.5 shrink-0 rounded-full ring-1 ring-white/20';
            swatch.style.background = r.swatch;
            row.append(swatch);
        }

        const label = document.createElement('span');
        label.dataset.action = 'select';
        label.className = 'min-w-0 flex-1 cursor-pointer truncate' + (r.state === 'off' || r.kind === 'missing' ? ' text-white/40' : r.active ? ' text-sky-300' : '');
        label.textContent = r.name;
        label.title = r.kind === 'missing' ? t('sceneGraph.missingModel', { name: r.name }) : r.active ? t('sceneGraph.activeCamera', { name: r.name }) : r.name;
        // camera with unsaved changes (viewer.js cameraViews)
        if (r.unsaved) {
            const note = document.createElement('span');
            note.className = 'shrink-0 text-amber-300/90';
            note.textContent = t('sceneGraph.unsaved');
            label.append(' ', note);
        }
        row.append(label);
        // linked instance of another part (duplicate.js)
        if (r.instanceOf !== null) {
            const m = document.createElement('span');
            m.className = 'shrink-0 text-sky-300/80';
            m.innerHTML = ICONS.instance;
            m.title = t('sceneGraph.instance', { name: r.instanceOf });
            row.append(m);
        }
        // locked (no moving, no materials) – toggled in its properties
        if (r.locked) {
            const m = document.createElement('span');
            m.className = 'shrink-0 text-white/45';
            m.innerHTML = ICONS.locked;
            m.title = t('sceneGraph.locked');
            row.append(m);
        }
        // model with morph targets (blend shapes): sliders in its properties
        if (r.morphs) {
            const m = document.createElement('span');
            m.className = 'shrink-0 text-violet-300';
            m.innerHTML = ICONS.morphs;
            m.title = t('sceneGraph.morphTargets', { count: r.morphs });
            row.append(m);
        }
        // model with a skeleton (skinned meshes): click shows/hides the bones (skeleton-view.js), lit while shown
        if (r.bones) {
            const m = document.createElement('span');
            m.dataset.action = 'skeleton';
            m.className = 'shrink-0 cursor-pointer ' + (r.skeletonShown ? 'text-sky-300' : 'text-emerald-300/80 hover:text-emerald-200');
            m.innerHTML = ICONS.skeleton;
            m.title = t('sceneGraph.skeleton', { count: r.bones });
            row.append(m);
        }
        // model with missing textures / missing model file: warning sign (details in the asset window)
        if (r.warn || r.kind === 'missing') {
            const warn = document.createElement('span');
            warn.dataset.action = 'warn';
            warn.className = 'shrink-0 cursor-pointer text-amber-300';
            warn.textContent = '⚠';
            warn.title = r.kind === 'missing' ? t('sceneGraph.missingModel', { name: r.name }) : t('sceneGraph.missingTextures', { count: r.warn });
            row.append(warn);
        }

        if (r.kind === 'surface') {
            const mat = document.createElement('span');
            mat.className = 'max-w-[45%] shrink-0 truncate text-white/40';
            mat.textContent = r.material;
            mat.title = t('sceneGraph.materialTitle', { name: mat.textContent });
            row.append(mat);
        }

        // entries with their own settings (environment, lights, camera, section): small arrow on the right,
        // so it is clear there is more than the checkbox – a click opens the properties like the name
        if (r.settings) {
            const more = document.createElement('span');
            more.dataset.action = 'select';
            more.className = 'flex size-4 shrink-0 cursor-pointer items-center justify-center text-white/40 hover:text-white';
            more.innerHTML = CHEVRON;
            more.title = t('sceneGraph.settings');
            row.append(more);
        }

        if (r.parts && r.hasChildren) {
            const count = document.createElement('span');
            count.className = 'shrink-0 tabular-nums text-white/40';
            count.textContent = r.parts;
            count.title = t('sceneGraph.solids', { count: r.parts });
            row.append(count);
        }
        return row;
    }

    _onClick(e) {
        const target = e.target.closest('[data-action]');
        const action = target?.dataset.action;
        const key = this.keyAt(target);
        if (!action || key === null) return;
        if (action === 'visible') {
            // partially visible -> all on, otherwise toggle (marked rows of a multi-selection: the tree decides)
            this.commands.visible(key, target.closest('[data-key]').dataset.state !== 'on');
        } else if (action === 'warn') {
            this.commands.warn(key);
        } else if (action === 'skeleton') {
            this.commands.skeleton(key);
        } else if (action === 'expand' && this._hasChildren.get(key)) {
            if (this.expanded.has(key)) this.expanded.delete(key);
            else this.expanded.add(key);
            this.render();
        } else if (action === 'select') {
            // detect double clicks ourselves: the first click rebuilds the rows, a native
            // dblclick would no longer reach the row
            const now = performance.now();
            const isDouble = this._lastClick.key === key && now - this._lastClick.time < 400;
            this._lastClick = { key: isDouble ? null : key, time: now };
            if (isDouble) this.commands.activate(key);
            else if (e.shiftKey) this.commands.toggleSelect(key);
            else this.commands.select(key);
        }
    }
}
