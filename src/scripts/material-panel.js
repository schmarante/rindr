// Material panel: scene materials + library, parameter editor, drag & drop, JSON.
//  - Scene: all used/created materials; materials of the current selection are marked
//  - Library: presets by category; double-click takes one over into the scene
//  - Every row is draggable (dataTransfer MATERIAL_MIME = { id, tab, def } or { libraryId } – material-transfer.js)
//  - Both lists as rows or tiles (toggle top right, remembered per browser)
//  - Previews: rendered spheres (material-thumbs.js, hooks.thumbs) with a spinner per material while its image is
//    made (only the one being rendered – they are made one after another; waiting ones stay quiet); reload button
//    top right makes all anew (current environment); CSS sphere if rendering failed.
//    Only swatches in view of the list (+ one row) are rendered, a queued one that scrolls away is dropped again –
//    the library's 200+ presets were all queued on its first opening, each a shader compile that blocks the GPU
//    process (the whole browser window froze now and then)
import { eventTarget, focusedIn } from './shadow-dom.js';
import { messageDialog } from './dialog.js';
import { materialDragData, libraryDragData } from './material-transfer.js';
import { graphDrivenParams, NODE_TYPES, nodeLabel, paramLabel, optionLabel, portLabel } from './material-graph.js';
import { materialGroups, graphValue } from './material-groups.js';
import { MATERIALS } from './config.js';
import { MATERIAL_TYPES, materialType, typeAllowsGraph } from './material-types.js';
import { MATERIAL_PRESETS, presetCategories, presetName, presetCategoryLabel, libraryComplete, loadLibraryPresets } from './material-presets.js';
import { libraryEvents } from './material-libraries.js';
import { t, has } from './i18n.js';
import { colorField, SELECT, CHECKBOX } from './ui-controls.js';
import { icon } from './icons.js';

const ICON_WARNING = icon('warning', 'size-3.5 shrink-0 fill-amber-400 drop-shadow');

// file names of the pictures the material's image nodes wait for (none when the nodes were removed)
function missingPictures(def) {
    const missing = def.render?.missing;
    if (!missing) return [];
    const keys = def.graph ? def.graph.nodes.filter(n => n.type === 'importMap' && missing[n.params?.map]).map(n => n.params.map) : Object.keys(missing);
    return [...new Set(keys.map(k => decodeURIComponent(String(missing[k].url).split(/[\\/]/).pop())))];
}

// badge: on a dark round ground like the usage badge (the bare triangle got lost on the previews)
function warningIcon(files, badge = false) {
    const w = document.createElement('span');
    w.className = badge ? 'flex size-4 items-center justify-center rounded-full bg-neutral-900 shadow ring-1 ring-black/40 [&>svg]:size-3' : 'flex shrink-0';
    w.innerHTML = ICON_WARNING;
    w.title = t('materials.panel.missingPictures', { files: files.join(', ') });
    return w;
}

export { MATERIAL_MIME } from './material-mime.js';
import { MATERIAL_MIME } from './material-mime.js';

// Display name of a texture map key (materials.maps.<key>, unknown keys as they are)
export const mapLabel = key => (has(`materials.maps.${key}`) ? t(`materials.maps.${key}`) : key);


const BTN = 'rounded px-2 py-0.5 text-white/80 hover:bg-white/15 disabled:opacity-40 disabled:hover:bg-transparent';
const ICON_BTN = BTN.replace('px-2 py-0.5', 'flex items-center justify-center p-1');
const ACTION_ICONS = {
    create: icon('material-new', 'size-4'),     // material ball with a plus (new material)
    merge: icon('merge', 'size-4'),             // a dashed circle moving into a solid one (merge identical ones)
    exportMtlx: icon('download', 'size-4'),     // MaterialX package of the material (materialx.js)
    importMtlx: icon('open', 'size-4'),         // MaterialX file / package into the scene
    loadLibrary: icon('folder', 'size-4'),      // an own library package into the library tab (material-libraries.js)
    exportLibrary: icon('download', 'size-4'),  // the scene's materials as a library package
    select: icon('select-objects', 'size-4'),   // dashed selection frame with a pointer
    assign: icon('assign', 'size-4'),           // the material ball with a curved arrow down onto the selection
    nodes: icon('nodes', 'size-4'),             // three connected nodes
    copy: icon('copy', 'size-4'),
    delete: icon('delete', 'size-4'),
};
const TAB = 'rounded px-2 py-0.5';
// the list keeps its height (up to 30 % of the player's height) – the material's settings below scroll instead of squeezing it away
const LIST = 'max-h-[30cqh] min-h-12 shrink-0 overflow-auto px-1 pb-1 select-none';
const VIEW_KEY = 'rindr.materials.view';
const CATEGORY_KEY = 'rindr.materials.category';   // category filter of the library ('' = all)
const VIEW_ICONS = {
    list: icon('view-list', 'size-3.5'),
    grid: icon('view-grid', 'size-3.5'),
};
const ICON_RELOAD = icon('reload', 'size-3.5');
const ICON_CHECKER = icon('checker', 'size-3.5');
const INPUT = 'w-14 flex-none rounded bg-white/10 px-1.5 py-0.5 text-right tabular-nums text-white outline-none focus:bg-white/20';

export class MaterialPanel {
    /**
     * @param {HTMLElement} root
     * @param {import('./material-manager.js').MaterialManager} manager
     * @param {object} hooks  { hasSelection() (a part to assign to), onAssignToSelection(id), onOpenNodeEditor(id),
     *                          thumbs (the previews, engine/material-previews.js) }
     */
    constructor(root, manager, hooks = {}) {
        this.root = root;
        this.manager = manager;
        this.hooks = hooks;
        // editing (parameters, node editor, new/copy/rename): config.js MATERIALS.editing and the player's 'material-editor'
        this.editing = MATERIALS.editing && hooks.editing !== false;
        this.tab = 'scene';
        this.current = null;        // material opened in the editor (ID)
        this.selectionIds = [];     // materials of the selection
        this.openGroups = new Set(['base']);
        this.thumbs = hooks.thumbs || null;   // the previews (engine/material-previews.js)
        this.lastThumb = new Map();           // material ID -> key of its last image (shown while the edited one renders)
        this.view = (() => { try { return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list'; } catch { return 'list'; } })();
        this.category = (() => { try { return localStorage.getItem(CATEGORY_KEY) || ''; } catch { return ''; } })();

        root.innerHTML = `
            <div class="flex items-center justify-between gap-2 px-3 py-2">
                <span class="font-medium">${t('materials.panel.title')}</span>
                <span class="flex gap-1">
                    <button data-act="merge" class="${ICON_BTN}" title="${t('materials.panel.mergeTitle')}" aria-label="${t('materials.panel.merge')}" hidden>${ACTION_ICONS.merge}</button>
                    <button data-act="import-mtlx" class="${ICON_BTN}" title="${t('materials.panel.importMtlxTitle')}" aria-label="${t('materials.panel.importMtlx')}">${ACTION_ICONS.importMtlx}</button>
                    ${MATERIALS.importExport ? `<button data-act="import" class="${BTN}" title="${t('materials.panel.importTitle')}">${t('materials.panel.import')}</button>
                    <button data-act="export" class="${BTN}" title="${t('materials.panel.exportTitle')}">${t('materials.panel.export')}</button>` : ''}
                    ${hooks.thumbs ? `<span class="mr-2 flex gap-0.5 p-0.5">
                        <button data-act="checker" class="rounded p-1" title="${t('materials.panel.checker')}">${ICON_CHECKER}</button>
                        <button data-act="reload-thumbs" class="rounded p-1 text-white/60 hover:bg-white/15 hover:text-white" title="${t('materials.panel.reloadThumbs')}">${ICON_RELOAD}</button>
                    </span>` : ''}
                    <span class="flex rounded bg-white/10 p-0.5">
                        <button data-view="list" class="rounded p-1" title="${t('materials.panel.viewList')}">${VIEW_ICONS.list}</button>
                        <button data-view="grid" class="rounded p-1" title="${t('materials.panel.viewGrid')}">${VIEW_ICONS.grid}</button>
                    </span>
                </span>
            </div>
            <div class="flex gap-1 px-3 pb-1.5">
                <button data-tab="scene" class="${TAB}">${t('materials.panel.tabs.scene')}</button>
                <button data-tab="library" class="${TAB}">${t('materials.panel.tabs.library')}</button>
                <select data-category class="${SELECT} ml-auto w-auto max-w-40" title="${t('materials.panel.categoryTitle')}" hidden></select>
                ${hooks.onLoadLibrary ? `<button data-act="load-library" class="${ICON_BTN}" title="${t('materials.libraries.loadTitle')}" aria-label="${t('materials.libraries.load')}" hidden>${ACTION_ICONS.loadLibrary}</button>` : ''}
                ${hooks.onExportLibrary ? `<button data-act="export-library" class="${ICON_BTN} ml-auto" title="${t('materials.libraries.exportSceneTitle')}" aria-label="${t('materials.libraries.exportScene')}">${ACTION_ICONS.exportLibrary}</button>` : ''}
                ${this.editing ? `<button data-act="new" class="${ICON_BTN}${hooks.onExportLibrary ? '' : ' ml-auto'}" title="${t('materials.panel.newTitle')}" aria-label="${t('materials.panel.newTitle')}">${ACTION_ICONS.create}</button>` : ''}
            </div>
            <div data-list class="${LIST}"></div>
            <div data-editor class="min-h-0 overflow-y-auto border-t border-white/10 px-3 py-2" hidden></div>
            <input data-file type="file" accept="application/json,.json" hidden>
        `;
        this.list = root.querySelector('[data-list]');
        this.thumbObserver = typeof IntersectionObserver === 'function'
            ? new IntersectionObserver(entries => this._onSwatchView(entries), { root: this.list, rootMargin: '64px 0px' })
            : null;
        this.editor = root.querySelector('[data-editor]');
        this.file = root.querySelector('[data-file]');

        root.addEventListener('click', e => this._onClick(e));
        // a scene row opens its material on pointerdown, not on click: a click was lost when the list was rebuilt
        // between down and up (an edited field commits on blur → update → new rows – the pressed row was gone) or when
        // the hand moved ≥ 4 px (rows are draggable – the browser starts a drag instead of a click)
        this.list.addEventListener('pointerdown', e => {
            if (e.button !== 0 || this.tab !== 'scene') return;
            const row = e.target.closest('[data-id]');
            if (!row) return;
            this.listPressed = true;   // no list rebuild until released (the row stays a drag source)
            // commit a field still being edited (number, name) to the material it belongs to before switching
            const focused = focusedIn(this.editor); if (this.editor.contains(focused)) focused.blur();
            this._select(row.dataset.id);
        });
        this.list.addEventListener('dblclick', e => {
            const row = e.target.closest('[data-library]');
            if (row) this.open(this.manager.fromLibrary(row.dataset.library).def.id, 'scene');
        });
        this.list.addEventListener('dragstart', e => {
            const row = e.target.closest('[data-drag]');
            if (!row) return;
            // a scene material with its whole description and this tab: droppable into another RINDR tab too
            const data = JSON.parse(row.dataset.drag);
            e.dataTransfer.setData(MATERIAL_MIME, JSON.stringify(data.id ? materialDragData(data.id, this.manager) : libraryDragData(data.libraryId)));
            e.dataTransfer.effectAllowed = 'copy';
        });
        this.file.addEventListener('change', () => this._import());
        this.categorySelect = root.querySelector('[data-category]');
        this.newButton = root.querySelector('[data-act="new"]');   // scene tab only (wish of the user)
        this.categorySelect.addEventListener('change', () => {
            this.category = this.categorySelect.value;
            try { localStorage.setItem(CATEGORY_KEY, this.category); } catch { /* storage blocked */ }
            this.render({ keepEditor: true });
        });
        manager.addEventListener('change', () => this.render());
        // own libraries added / removed: the library tab anew
        libraryEvents.addEventListener('change', () => { if (this.tab === 'library') this.render({ keepEditor: true }); }, { signal: hooks.signal });
        manager.addEventListener('update', () => this.render({ keepEditor: true }));
        // while a mouse button is held (slider, colour picker, number drag – in the panel or the node editor) the
        // material previews keep their image; the new one is rendered on release (wish of the user)
        // (not on selects: their list is native – the pointerup goes there and the hold stayed on, the type change kept
        // the old picture)
        window.addEventListener('pointerdown', e => { if (!eventTarget(e).closest?.('select, option')) this.holdThumbs = true; }, { capture: true, signal: hooks.signal });
        // after the click/drag ended (next task): previews held back meanwhile, a list rebuild that waited
        const release = () => {
            const thumbs = this.holdThumbs && this.thumbsStale;
            this.holdThumbs = false;
            if (!thumbs && !this.listPressed) return;
            setTimeout(() => {
                this.listPressed = false;
                const list = this.listStale || thumbs;
                this.thumbsStale = this.listStale = false;
                if (list) this.render({ keepEditor: true });
            });
        };
        window.addEventListener('pointerup', release, { capture: true, signal: hooks.signal });
        window.addEventListener('pointercancel', release, { capture: true, signal: hooks.signal });
        this.thumbs?.addEventListener('start', e => this._onThumbStart(e.detail));
        this.thumbs?.addEventListener('ready', e => this._onThumb(e.detail));
        this.thumbs?.addEventListener('reload', () => this.render({ keepEditor: true }));
        this.render();
    }

    /** Selection in the scene graph changed: the ids of its materials (none: nothing or no part selected) */
    setSelection(ids) {
        this.selectionIds = ids;
        if (this.selectionIds.length && this.tab === 'scene') this._setCurrent(this.selectionIds[0]);
        this.render();
    }

    /** After undo/redo: the selection's materials anew (ids), the opened material stays */
    refresh(ids) {
        this.selectionIds = ids;
        if (this.current && !this.manager.get(this.current)) this.current = null;
        this.render();
    }

    /** the library tab on one category (an own library just loaded) */
    showLibrary(category) {
        this.tab = 'library';
        this.category = category;
        try { localStorage.setItem(CATEGORY_KEY, category); } catch { /* storage blocked */ }
        this.render({ keepEditor: true });
    }

    open(id, tab = this.tab) {
        this._setCurrent(id);
        this.tab = tab;
        this.render();
    }

    // a scene row pressed: open its material without rebuilding the list (highlight moved in place)
    _select(id) {
        if (id === this.current) return;
        this._setCurrent(id);
        for (const row of this.list.querySelectorAll('[data-id]')) {
            const on = row.dataset.id === id;
            row.classList.toggle('bg-sky-500/30', on);
            row.classList.toggle('hover:bg-white/10', !on);
        }
        this._renderEditor();
    }

    // opened material changed (list click, selection, new/copy): onCurrentChange – e.g. an open node editor follows
    _setCurrent(id) {
        if (id === this.current) return;
        this.current = id;
        if (id) this.hooks.onCurrentChange?.(id);
    }

    render({ keepEditor = false } = {}) {
        this.root.querySelectorAll('[data-tab]').forEach(b => {
            b.className = TAB + (b.dataset.tab === this.tab ? ' bg-sky-500/40 text-white' : ' text-white/70 hover:bg-white/15');
        });
        const checker = this.root.querySelector('[data-act="checker"]');
        if (checker) checker.className = 'rounded p-1' + (this.thumbs.checker ? ' bg-sky-500/40 text-white' : ' text-white/60 hover:bg-white/15 hover:text-white');
        this.root.querySelectorAll('[data-view]').forEach(b => {
            b.className = 'rounded p-1' + (b.dataset.view === this.view ? ' bg-sky-500/40 text-white' : ' text-white/60 hover:bg-white/15');
        });
        this.list.className = LIST + (this.view === 'grid' ? ' grid grid-cols-4 content-start gap-1' : '');
        if (this.listPressed) { this.listStale = true; if (!keepEditor || !this.editor.contains(focusedIn(this.editor))) this._renderEditor(); return; }
        this.categorySelect.hidden = this.tab !== 'library';
        if (this.newButton) this.newButton.hidden = this.tab === 'library';
        for (const [act, tab] of [['load-library', 'library'], ['export-library', 'scene']]) {
            const b = this.root.querySelector(`[data-act="${act}"]`);
            if (b) b.hidden = this.tab !== tab;
        }
        // the rows are built anew: the previews asked for by the old ones are dropped (another category or tab – its
        // previews first; the new rows ask again for what is in view)
        this.thumbObserver?.disconnect();
        if (this.thumbs) for (const sw of this.list.querySelectorAll('[data-thumb]')) this.thumbs.cancel(sw.dataset.group, sw.dataset.thumb);
        if (this.tab === 'scene') this._renderScene(); else this._renderLibrary();
        if (!keepEditor || !this.editor.contains(focusedIn(this.editor))) this._renderEditor();
    }

    // --- Lists ---

    _renderScene() {
        const frag = document.createDocumentFragment();
        const entries = this.manager.list;
        if (!entries.length) frag.append(el('div', 'px-2 py-1 text-white/40', t('materials.panel.empty')));
        // materials of the selection first
        const sel = new Set(this.selectionIds);
        const counts = this.manager.usageCounts();
        entries.sort((a, b) => (sel.has(b.def.id) - sel.has(a.def.id)) || a.def.name.localeCompare(b.def.name));
        for (const entry of entries) {
            const { def } = entry;
            const row = this._row(def.name, def.params, JSON.stringify({ id: def.id }), this._sceneThumb(entry));
            row.dataset.id = def.id;
            if (def.id === this.current) row.classList.add('bg-sky-500/30');
            else row.classList.add('hover:bg-white/10');
            const usage = counts.get(def.id) || 0;
            const missingFiles = missingPictures(def);
            if (this.view === 'grid') {
                // tile: selection as a ring around the swatch, usage count as a badge
                if (sel.has(def.id)) {
                    row.firstChild.classList.replace('ring-white/20', 'ring-amber-300');
                    row.firstChild.classList.remove('ring-1');
                    row.firstChild.classList.add('ring-2');
                    row.title = t('materials.panel.selectionBadge');
                }
                // usage count as a badge on the preview's corner (plain grey text got lost on the images)
                // missing pictures: warning triangle next to it
                if (usage || missingFiles.length) {
                    const corner = el('span', 'absolute -top-1.5 -right-1.5 flex items-center gap-0.5', '');
                    if (missingFiles.length) corner.append(warningIcon(missingFiles, true));
                    if (usage) corner.append(el('span', 'h-4 min-w-4 rounded-full bg-sky-500 px-1 text-center text-[10px] leading-4 font-medium tabular-nums text-white shadow ring-1 ring-black/40', String(usage)));
                    row.firstChild.append(corner);
                }
            } else {
                if (sel.has(def.id)) row.append(el('span', 'shrink-0 rounded bg-amber-400/20 px-1 text-[10px] text-amber-200', t('materials.panel.selectionBadge')));
                if (missingFiles.length) row.append(warningIcon(missingFiles));
                row.append(el('span', 'w-6 shrink-0 text-right tabular-nums text-white/40', usage ? String(usage) : ''));
            }
            if (def.source === 'step') row.title = t('materials.panel.stepPlaceholderHint');
            if (def.source === 'import') row.title = t('materials.panel.importedHint');
            frag.append(row);
        }
        this.list.replaceChildren(frag);
        this.root.querySelector('[data-act="merge"]').hidden = !this.manager.hasNameTwins();
    }

    _renderLibrary() {
        this.root.querySelector('[data-act="merge"]').hidden = true;
        // the category presets come with the first look at the library (material-presets.js) – shown again then
        if (!libraryComplete()) loadLibraryPresets().then(() => { if (this.tab === 'library') this.render({ keepEditor: true }); }).catch(err => console.warn('[Materials] library:', err));
        const frag = document.createDocumentFragment();
        // category filter (right of the tabs): all, or one category – only categories that have presets
        this.hooks.onLibraryShown?.();   // own libraries remembered in this browser (loaded once)
        const used = presetCategories().filter(cat => MATERIAL_PRESETS.some(p => p.category === cat));
        if (this.category && !used.includes(this.category) && libraryComplete()) this.category = '';
        const options = [new Option(t('materials.panel.allCategories'), '', false, !this.category),
            ...used.map(cat => new Option(presetCategoryLabel(cat), cat, false, cat === this.category))];
        this.categorySelect.replaceChildren(...options);
        for (const cat of used) {
            if (this.category && cat !== this.category) continue;
            const head = el('div', 'col-span-full flex items-center gap-1 px-2 pt-1.5 pb-0.5 text-[10px] uppercase tracking-wide text-white/40', '');
            head.append(el('span', 'min-w-0 flex-1 truncate', presetCategoryLabel(cat)));
            // own library: assign by name, save its package, remove it (from this browser)
            if (cat.startsWith('lib:')) {
                const id = cat.slice(4);
                for (const [act, ic, key] of [['library-assign', 'assign', 'assignByName'], ['library-save', 'download', 'save'], ['library-remove', 'delete', 'remove']]) {
                    if (!this.hooks.onLibraryAction) break;
                    const b = el('button', ICON_BTN + ' normal-case', '');
                    b.innerHTML = icon(ic, 'size-3.5');
                    Object.assign(b.dataset, { act, lib: id });
                    b.title = t(`materials.libraries.${key}Title`);
                    b.setAttribute('aria-label', t(`materials.libraries.${key}`));
                    head.append(b);
                }
            }
            frag.append(head);
            for (const p of MATERIAL_PRESETS.filter(p => p.category === cat)) {
                const row = this._row(presetName(p.libraryId), p.params, JSON.stringify({ libraryId: p.libraryId }), this._libraryThumb(p));
                row.dataset.library = p.libraryId;
                row.classList.add('hover:bg-white/10');
                row.title = t('materials.panel.libraryHint');
                frag.append(row);
            }
        }
        this.list.replaceChildren(frag);
    }

    // --- Previews ---

    // a preview by its description (engine/material-previews.js – which material is rendered is decided there); a scene
    // material's own image: the last one of it is shown while the new one renders
    _libraryThumb(preset) {
        return this.thumbs?.library(preset.libraryId) ?? null;
    }

    _sceneThumb(entry) {
        if (!this.thumbs) return null;
        const thumb = this.thumbs.scene(entry.def.id);
        return thumb.persist ? thumb : { ...thumb, previous: this.thumbs.url(this.lastThumb.get(entry.def.id)) };
    }

    /** Current sphere image of a scene material (requested if there is none yet) – node editor's output node;
     *  size: output pixels (another size = its own image, kept apart from the list's) */
    thumbUrl(id, size = null) {
        const entry = this.manager.get(id);
        if (!entry || !this.thumbs) return null;
        let thumb = this._sceneThumb(entry);
        if (!size) {
            if (!this.thumbs.has(thumb.key)) this._requestThumb(thumb);
            return this.thumbs.url(thumb.key) ?? thumb.previous ?? null;
        }
        // own size: own key and group; until the new image is there, the last one of that size
        const group = `${size}:${thumb.group}`, last = this.lastSized ??= new Map();
        thumb = { ...thumb, key: `${thumb.key}|${size}`, group, size };
        if (!this.thumbs.has(thumb.key)) this._requestThumb(thumb);
        const url = this.thumbs.url(thumb.key);
        if (url) last.set(group, thumb.key);
        return url ?? this.thumbs.url(last.get(group)) ?? null;
    }

    // render a preview – held back while a mouse button is down (then the previous image stays, see constructor)
    _requestThumb(thumb) {
        if (this.holdThumbs) { this.thumbsStale = true; return; }
        this.thumbs.request(thumb);
    }

    // swatch of a material: rendered image when there; while it is made a spinner over the previous image (reload) or
    // an empty tile (new) – only on the one being rendered right now, the waiting ones without; editing keeps the
    // material's last image without a spinner; failed: the CSS sphere.
    // animate (an image just arrived): the new image fades in over the old one, the spinner fades out
    _paint(sw, thumb, params, animate = false) {
        if (!this.thumbs || !thumb) { sw.style.background = swatch(params); sw.classList.add('ring-1'); return; }
        const { key, group } = thumb;
        if (!this.thumbs.has(key)) this._thumbWhenVisible(sw, thumb);
        const fresh = this.thumbs.has(key), url = this.thumbs.url(key);
        const image = url ?? (fresh ? null : thumb.previous ?? null);
        const busy = !fresh && (!!url || !thumb.previous) && this.thumbs.active === key;
        if (fresh && url && !group.startsWith('lib:')) this.lastThumb.set(group, key);
        const background = image ? `url(${image}) center/cover no-repeat` : fresh ? swatch(params) : '';
        if (animate && background && sw.dataset.bg !== background) fadeIn(sw, background);
        else { finishFades(sw); sw.style.background = background; }
        sw.dataset.bg = background;
        sw.classList.toggle('bg-white/5', !image && !fresh);
        if (!sw.classList.contains('ring-2')) sw.classList.toggle('ring-1', !image);
        const spinner = sw.querySelector('[data-spin]:not([data-leaving])');
        if (busy && !spinner) {
            const size = this.view === 'grid' ? 'size-5' : 'size-3';
            const spin = el('span', `absolute inset-0 m-auto ${size} animate-spin rounded-full border-2 border-white/20 border-t-sky-400 transition-opacity duration-300`);
            spin.dataset.spin = '';
            sw.append(spin);
        } else if (!busy && spinner) {
            if (animate) fadeOut(spinner); else spinner.remove();
        }
    }

    // request the swatch's image once it is in view of the list (without IntersectionObserver: right away)
    _thumbWhenVisible(sw, thumb) {
        if (!this.thumbObserver) { this._requestThumb(thumb); return; }
        if (thumb.kind) sw.thumbRequest = thumb;   // a whole description (a repaint after 'ready' passes only key + group)
        if (sw.inView && sw.thumbRequest) this._requestThumb(sw.thumbRequest);
        else this.thumbObserver.observe(sw);
    }

    _onSwatchView(entries) {
        for (const { target: sw, isIntersecting } of entries) {
            sw.inView = isIntersecting;
            const thumb = sw.thumbRequest;
            if (!thumb || this.thumbs.has(thumb.key)) continue;
            if (isIntersecting) this._requestThumb(thumb);
            else this.thumbs.cancel(thumb.group, thumb.key);
        }
    }

    // the spinner moves to the swatch(es) whose image is being rendered now
    _onThumbStart({ key, previous }) {
        for (const k of [previous, key]) {
            if (!k) continue;
            for (const sw of this.list.querySelectorAll(`[data-thumb="${k}"]`)) {
                // the full request keeps the previous image under the spinner (edited material)
                const thumb = sw.thumbRequest?.key === k ? sw.thumbRequest : { key: k, group: sw.dataset.group };
                this._paint(sw, thumb, JSON.parse(sw.dataset.params));
            }
        }
    }

    _onThumb({ key }) {
        for (const sw of this.list.querySelectorAll(`[data-thumb="${key}"]`)) {
            const group = sw.dataset.group;
            if (!this.thumbs.url(key) && !group.startsWith('lib:')) this.lastThumb.delete(group);
            this._paint(sw, { key, group }, JSON.parse(sw.dataset.params), true);
        }
    }

    _row(name, params, dragData, thumb) {
        const grid = this.view === 'grid';
        const row = el('div', grid
            ? 'relative flex cursor-grab flex-col items-center gap-1 rounded px-1 pt-1.5 pb-1'
            : 'flex cursor-grab items-center gap-2 rounded px-2 py-0.5');
        row.draggable = true;
        row.dataset.drag = dragData;
        const sw = el('span', (grid ? 'size-14 rounded-md' : 'size-5 rounded-sm') + ' relative shrink-0 ring-white/20');
        this._paint(sw, thumb, params);
        if (thumb) {
            sw.dataset.thumb = thumb.key;
            sw.dataset.group = thumb.group;
            sw.dataset.params = JSON.stringify(params);
        }
        const label = el('span', grid ? 'line-clamp-2 w-full text-center text-[10px] leading-tight break-words' : 'min-w-0 flex-1 truncate', name);
        if (grid) label.title = name;
        row.append(sw, label);
        return row;
    }

    // --- Editor ---

    _renderEditor() {
        const entry = this.tab === 'scene' && this.current ? this.manager.get(this.current) : null;
        if (!entry) { this.editor.hidden = true; this.editor.replaceChildren(); return; }
        const { def } = entry;
        this.editor.hidden = false;
        const frag = document.createDocumentFragment();

        const editing = this.editing;   // config.js MATERIALS.editing + the player's 'material-editor' feature
        const type = materialType(def.params);
        if (editing) {
            const name = el('input', 'mb-1.5 w-full rounded bg-white/10 px-1.5 py-0.5 text-white outline-none focus:bg-white/20');
            name.value = def.name;
            name.onchange = () => this.manager.rename(def.id, name.value.trim() || def.name);
            frag.append(name);
            frag.append(this._typeRow(def));
        } else frag.append(el('div', 'mb-1.5 truncate font-medium', def.name));

        const info = el('div', 'mb-1.5 flex flex-wrap items-center gap-1');
        info.append(el('span', 'text-white/40', t('materials.panel.id', { id: def.id })));
        // actions as icons, the label as tooltip
        const action = (act, name, label, title = label, extra = '') => {
            const b = el('button', ICON_BTN + extra);
            b.innerHTML = ACTION_ICONS[name];
            b.dataset.act = act;
            b.title = title;
            b.setAttribute('aria-label', label);
            return b;
        };
        const users = action('select-users', 'select', t('materials.panel.selectObjects'), t('materials.panel.selectObjectsTitle'), ' ml-auto');
        users.disabled = this.manager.usage(def.id) === 0;
        const assign = action('assign', 'assign', t('materials.panel.assignSelection'));
        assign.disabled = !this.hooks.hasSelection?.();
        info.append(users);
        const nodes = action('nodes', 'nodes', t('materials.panel.nodes'));
        const dup = action('duplicate', 'copy', t('materials.panel.duplicate'));
        const exp = action('export-mtlx', 'exportMtlx', t('materials.panel.exportMtlx'), t('materials.panel.exportMtlxTitle'));
        const del = action('delete', 'delete', t('materials.panel.delete'), undefined, ' hover:text-red-300');
        del.disabled = this.manager.usage(def.id) > 0;
        del.title = del.disabled ? t('materials.panel.deleteInUse') : t('materials.panel.deleteTitle');
        info.append(assign, ...(editing ? [...(typeAllowsGraph(type) ? [nodes] : []), dup] : []), exp, del);
        frag.append(info);
        if (!editing) { this.editor.replaceChildren(frag); return; }

        const maps = Object.keys(def.render?.maps || {});
        if (maps.length) {
            const names = maps.map(mapLabel).join(', ');
            frag.append(el('div', 'mb-1 text-white/50', t('materials.panel.importedTextures', { names })));
        }

        // the material's groups – the same list as the node editor's material output (material-groups.js): a value
        // the node graph drives stays in its field, locked and showing the graph's value (user: "disable the
        // field and fill it with the respective value"); the graph's settings and its inputs without a value in their groups
        const withGraph = !!def.graph?.nodes?.length && typeAllowsGraph(type);
        const linked = new Map();   // graph input → its source node
        if (withGraph) {
            const out = def.graph.nodes.find(n => n.type === 'output');
            for (const l of def.graph.links) if (l.to.node === out?.id) linked.set(l.to.port, def.graph.nodes.find(n => n.id === l.from.node));
        }
        if (linked.size) frag.append(el('div', 'mb-1 text-white/50', t('materials.panel.graphControlled')));
        const driven = withGraph ? graphDrivenParams(def.graph, def.render?.maps) : {};   // factors: the value stays
        const outParams = withGraph ? { ...defaultOutputParams(), ...def.graph.nodes.find(n => n.type === 'output')?.params } : {};
        for (const g of materialGroups(type, withGraph)) {
            const rows = g.rows.filter(r => r.param || r.setting || linked.has(r.input));   // an input without a value: only linked
            if (!rows.length) continue;
            const open = this.openGroups.has(g.key);
            const head = el('button', 'mt-1 flex w-full items-center gap-1 text-left text-white/60 hover:text-white');
            head.innerHTML = icon('caret-right', `size-3 ${open ? 'rotate-90' : ''}`);
            head.append(t(`materials.paramGroups.${g.key}`));
            head.dataset.group = g.key;
            const box = el('div', open ? 'mt-0.5' : 'hidden');
            for (const r of rows) {
                if (r.setting) box.append(this._settingRow(def, r.setting, outParams[r.setting]));
                else if (r.param) {
                    const src = r.input && linked.get(r.input);
                    box.append(this._paramRow(def, r.param, src ? { node: src.id, type: src.type, factor: r.factor || !!driven[r.param.key]?.factor,
                        value: graphValue(this.manager.get(def.id), r.input, r.param) } : null));
                } else box.append(this._inputRow(def, r.input, linked.get(r.input)));
            }
            frag.append(head, box);
        }
        this.editor.replaceChildren(frag);
    }

    /** the baked values of the node graph are there (graph-apply.js): the locked fields show them */
    refreshValues(id) {
        if (id !== this.current || this.tab !== 'scene' || this.editor.contains(focusedIn(this.editor))) return;
        this._renderEditor();
    }

    // a setting of the node graph's output (tile size, resolution, relief, displacement)
    _settingRow(def, key, value) {
        const p = NODE_TYPES.output.params.find(q => q.key === key);
        const row = el('div', 'mb-1 grid grid-cols-[5.5rem_1fr] items-center gap-1.5');
        const label = el('span', 'truncate text-white/60', paramLabel('output', key));
        label.title = t(`materials.graphParams.${key}`);
        const ctl = el('div', 'flex min-w-0 items-center gap-1');
        const set = v => this.manager.setOutputParams(def.id, { [key]: v });
        if (p.kind === 'select') {
            const sel = el('select', SELECT);
            for (const o of p.options) sel.append(new Option(optionLabel('output', key, o), o, false, o === value));
            sel.onchange = () => set(sel.value);
            ctl.append(sel);
        } else {
            const n = el('input', INPUT);
            n.type = 'number';
            Object.assign(n, { min: p.min, max: p.max, step: p.step, value: round(value) });
            // the tile size spans 10–10 000 mm: only the field (a slider over that range is useless)
            if (key !== 'size') {
                const r = el('input', 'min-w-0 flex-1 accent-sky-400');
                r.type = 'range';
                Object.assign(r, { min: p.min, max: p.max, step: p.step, value });
                r.oninput = () => { n.value = round(Number(r.value)); set(Number(r.value)); };
                n.onchange = () => { r.value = n.value; set(Number(n.value)); };
                ctl.append(r);
            } else n.onchange = () => set(Math.min(p.max, Math.max(p.min, Number(n.value) || p.default)));
            ctl.append(n);
        }
        row.append(label, ctl);
        return row;
    }

    // an input of the node graph without a value of its own (normal map, relief …), linked: its node
    _inputRow(def, input, src) {
        const row = el('div', 'mb-1 grid grid-cols-[5.5rem_1fr] items-center gap-1.5');
        const label = el('span', 'truncate text-white/60', portLabel('output', 'inputs', input));
        label.title = label.textContent;
        row.append(label, this._drivenLink(def, { node: src.id, type: src.type }, false));
        return row;
    }

    // a value the graph drives: its node (click → node editor, the node shown)
    _drivenLink(def, d, small, factor = false) {
        const name = d.type === 'importMap' ? t('nodeEditor.imageFromFileNode') : nodeLabel(d.type);
        const b = el('button', small
            ? 'shrink-0 rounded bg-sky-500/15 px-1 text-sky-200 hover:bg-sky-500/30'
            : 'min-w-0 flex-1 truncate rounded bg-sky-500/15 px-1.5 py-0.5 text-left text-sky-200 hover:bg-sky-500/30');
        // the graph's mark: the checker icon (a factor: ×), with the node's name where there is room
        if (factor) b.textContent = '×';
        else {
            b.classList.add('flex', 'items-center', 'gap-1');
            b.innerHTML = ICON_CHECKER;
            if (!small) b.append(el('span', 'min-w-0 truncate', name));
        }
        b.title = t(factor ? 'materials.panel.drivenFactorTitle' : 'materials.panel.drivenTitle', { node: name });
        b.onclick = () => this.hooks.onOpenNodeEditor?.(def.id, d.node);
        return b;
    }

    // material type (material-types.js): Standard or one special kind – decides the parameters shown
    _typeRow(def) {
        const row = el('label', 'mb-1.5 grid grid-cols-[5.5rem_1fr] items-center gap-1.5');
        row.append(el('span', 'truncate text-white/60', t('materials.panel.type')));
        const select = el('select', SELECT);
        select.title = t('materials.panel.typeTitle');
        const type = materialType(def.params);
        for (const k of Object.keys(MATERIAL_TYPES)) select.append(new Option(t(`materials.types.${k}`), k, false, k === type));
        select.onchange = () => {
            this.manager.setType(def.id, select.value);
            this._renderEditor();   // the update keeps the editor while it has the focus – the values change with the type
        };
        row.append(select);
        return row;
    }

    // a value of the material; `link` = { node, type, value }: the node graph drives it – the field locked, showing the
    // graph's value (a constant, the mean of a baked map), a link to its node behind it
    _paramRow(def, p, link = null) {
        const row = el('div', 'mb-1 grid grid-cols-[5.5rem_1fr] items-center gap-1.5');
        const ctl = el('div', 'flex min-w-0 items-center gap-1');
        const value = link && !link.factor ? link.value ?? def.params[p.key] ?? p.default : def.params[p.key] ?? p.default;
        const set = v => this.manager.setParams(def.id, { [p.key]: v });
        if (p.type === 'color') {
            ctl.append(colorField(value, { onInput: set }));
        } else if (p.type === 'select') {
            // one of a list (stored as its key; labels materials.paramOptions.<param>.<key>)
            const s = el('select', SELECT);
            for (const o of p.options) s.append(new Option(t(`materials.paramOptions.${p.key}.${o}`), o, false, o === value));
            s.onchange = () => set(s.value);
            ctl.append(s);
        } else if (p.toggle) {
            // on/off (stored as 0 / 1 like the other values)
            const cb = el('input', CHECKBOX);
            cb.type = 'checkbox';
            cb.checked = value > 0;
            cb.onchange = () => set(cb.checked ? 1 : 0);
            ctl.append(cb);
        } else {
            const step = p.step ?? (p.max - p.min) / 100;
            const r = el('input', 'min-w-0 flex-1 accent-sky-400');
            r.type = 'range';
            Object.assign(r, { min: p.min, max: p.max, step, value });
            const n = el('input', INPUT);
            n.type = 'number';
            Object.assign(n, { min: p.min, max: p.max, step, value: round(value) });
            r.oninput = () => { n.value = round(Number(r.value)); set(Number(r.value)); };
            n.onchange = () => { r.value = n.value; set(Number(n.value)); };
            ctl.append(r, n);
        }
        // a map that multiplies the value (grass masks, a picture from the file): the value stays editable, × behind it
        if (link?.factor) ctl.append(this._drivenLink(def, link, true, true));
        else if (link) lockControls(ctl, this._drivenLink(def, link, true));
        // the name (cut off when long – in full as its tooltip, with an explanation where there is one)
        const name = el('span', 'truncate text-white/60', t(`materials.params.${p.key}`));
        name.title = has(`materials.paramHints.${p.key}`) ? t(`materials.paramHints.${p.key}`) : name.textContent;
        row.append(name, ctl);
        return row;
    }

    // --- Actions ---

    _onClick(e) {
        const view = e.target.closest('[data-view]');
        if (view) {
            this.view = view.dataset.view;
            try { localStorage.setItem(VIEW_KEY, this.view); } catch { /* storage blocked */ }
            this.render({ keepEditor: true });
            return;
        }
        const tab = e.target.closest('[data-tab]');
        if (tab) { this.tab = tab.dataset.tab; this.render(); return; }
        const group = e.target.closest('[data-group]');
        if (group) {
            const g = group.dataset.group;
            if (this.openGroups.has(g)) this.openGroups.delete(g); else this.openGroups.add(g);
            this._renderEditor();
            return;
        }
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'export' && MATERIALS.importExport) return this._export();
        if (act === 'import' && MATERIALS.importExport) return this.file.click();
        if (act === 'new' && this.editing) {
            const entry = this.manager.create({ name: t('materials.defaultNames.new'), params: { color: '#b0b0b0', roughness: 0.4 } });
            return this.open(entry.def.id, 'scene');
        }
        if (act === 'reload-thumbs') return this.thumbs?.reload();
        if (act === 'checker') return this.thumbs?.setChecker(!this.thumbs.checker);
        if (act === 'merge') return this.hooks.onMergeDuplicates?.();
        if (act === 'import-mtlx') return this.hooks.onImportMaterials?.();
        if (act === 'load-library') return this.hooks.onLoadLibrary?.();
        if (act === 'export-library') return this.hooks.onExportLibrary?.();
        if (act?.startsWith('library-')) return this.hooks.onLibraryAction?.(act.slice(8), e.target.closest('[data-act]').dataset.lib);
        if (act === 'export-mtlx' && this.current) return this.hooks.onExportMaterial?.(this.current);
        if (act === 'assign' && this.current) return this.hooks.onAssignToSelection?.(this.current);
        if (act === 'nodes' && this.current && this.editing) return this.hooks.onOpenNodeEditor?.(this.current);
        if (act === 'select-users' && this.current) return this.hooks.onSelectUsers?.(this.current);
        if (act === 'duplicate' && this.current) return this.open(this.manager.duplicate(this.current).def.id, 'scene');
        if (act === 'delete' && this.current) {
            if (this.manager.remove(this.current)) { this.current = null; this.render(); }
            return;
        }
        // scene rows: opened on pointerdown (constructor)
    }

    _export() {
        const json = JSON.stringify(this.manager.toJSON(), null, 2);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        a.download = t('materials.panel.exportFileName');
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    async _import() {
        const file = this.file.files[0];
        this.file.value = '';
        if (!file) return;
        try {
            const entries = this.manager.fromJSON(JSON.parse(await file.text()));
            if (entries[0]) this.open(entries[0].def.id, 'scene');
        } catch (err) {
            messageDialog({ title: t('materials.panel.importErrorTitle'), message: t('materials.panel.importFailed', { message: err.message }), anchor: this.root });
        }
    }
}

// --- Smooth image changes: a layer with the new image fades in over the swatch, then becomes its background ---

const FADE_MS = 300;

function fadeIn(sw, background) {
    finishFades(sw);
    const layer = el('span', 'pointer-events-none absolute inset-0 rounded-[inherit] opacity-0 transition-opacity');
    layer.style.transitionDuration = `${FADE_MS}ms`;
    layer.style.background = background;
    layer.dataset.fade = '';
    sw.prepend(layer);   // below the spinner and the usage badge
    layer.getBoundingClientRect();   // start from opacity 0
    layer.style.opacity = '1';
    layer._done = () => { sw.style.background = background; layer.remove(); };
    layer.addEventListener('transitionend', layer._done, { once: true });
    setTimeout(() => layer.isConnected && layer._done(), FADE_MS + 100);   // no transition event (hidden tab etc.)
}

// a fade still running: jump to its end (a newer image comes)
function finishFades(sw) {
    for (const layer of sw.querySelectorAll('[data-fade]')) layer._done();
}

function fadeOut(node) {
    node.dataset.leaving = '';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), FADE_MS);
}

// CSS preview of a material (hinted sphere)
export function swatch(params) {
    // subsurface: the colour of the scattering shows (toon.js mixes it the same way)
    const c = (params.subsurface ?? 0) > 0.5 ? (params.subsurfaceColor || '#ffffff') : (params.color || '#808080');
    // cloud: soft white puffs (until the rendered preview is there)
    if ((params.cloud ?? 0) > 0) {
        const k = params.cloudColor || '#ffffff';
        return `radial-gradient(circle at 35% 55%, ${k} 0 22%, transparent 34%), radial-gradient(circle at 62% 45%, ${k} 0 26%, transparent 38%), radial-gradient(circle at 50% 66%, ${k}cc 0 30%, transparent 44%)`;
    }
    // glowing marble: dark stone with the vein colour glowing inside
    if ((params.marble ?? 0) > 0) {
        const m = params.marbleColor || '#33ff73';
        return `radial-gradient(circle at 32% 28%, #ffffffaa 0, transparent 22%), radial-gradient(circle at 58% 62%, ${m}cc 0, ${m}40 38%, ${c} 72%)`;
    }
    const metal = params.metalness ?? 0;
    const rough = params.roughness ?? 0.5;
    if ((params.transmission ?? 0) > 0.5) {
        return `radial-gradient(circle at 35% 30%, #ffffffcc 0 12%, transparent 30%), conic-gradient(#ffffff22 25%, #ffffff08 0 50%, #ffffff22 0 75%, #ffffff08 0) 0 0/6px 6px, ${c}33`;
    }
    const hi = rough < 0.3 ? '#ffffff' : '#ffffffaa';
    const edge = metal > 0.5 ? '#000000cc' : '#00000088';
    const spot = Math.round(8 + rough * 30);
    return `radial-gradient(circle at 32% 28%, ${hi} 0, ${c} ${spot}%, ${c} 55%, ${edge} 100%)`;
}

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
}

/** controls of a value the node graph drives: locked (inputs disabled, colour field not clickable); `link` behind
 *  them (material panel – the output node shows the linked port instead), `title` the tooltip */
export function lockControls(ctl, link, title = link?.title) {
    for (const input of ctl.querySelectorAll('input, select, button')) input.disabled = true;
    for (const child of ctl.children) child.classList.add('pointer-events-none', 'opacity-50');
    if (title) ctl.title = title;
    if (link) ctl.append(link);
}

const defaultOutputParams = () => Object.fromEntries(NODE_TYPES.output.params.map(p => [p.key, p.default]));

function round(v) {
    return Math.round(v * 100) / 100;
}
