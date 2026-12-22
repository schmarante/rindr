// Properties panel for the selected scene-graph entry.
//  - Model/assembly/part: translation + rotation (XYZ), gizmo mode, reset, size (width × height × depth)
//  - Light: position (XYZ), intensity, colour
//  - Environment: intensity, rotation, show background, ground shadow, ground reflection, bad weather (puddles),
//    flatten ground (+ capture height)
//  - Camera: focal length (FOV)
//  - Section plane: position + rotation, axis X/Y/Z, flip side, colour of the cut surface
//  The values come from parameter objects of the engine (engine/panel-params.js – ctx.params): plain data in, patches out;
//  no scene objects here (notes/render-split.md stage 1).
import { focusedIn } from './shadow-dom.js';
import { PERSPECTIVE_LIMIT, MAX_VIEW_ANGLE, MIN_VIEW_ANGLE } from './fisheye.js';
import { t, has, getLocale } from './i18n.js';
import { STYLE_MODES } from './style-filters.js';
import { MAPPING_TYPES, MAPPING_AXES, DEFAULT_MAPPING, isPlain } from './uv-mapping.js';
import { draggable, fmt, INPUT, SELECT, colorField } from './ui-controls.js';
import { icon } from './icons.js';
import { DOF_RAMP, MIN_FOCUS_MM } from './dof.js';
import { NEUTRAL_DEVELOP } from './develop.js';

let checkId = 0;   // ids for <label for>

// expanded effect sections in the camera panel (per browser, not in the scene)
const EXPANDED_KEY = 'rindr.expandedSections';
const expanded = new Set((() => { try { return JSON.parse(localStorage.getItem(EXPANDED_KEY)) || []; } catch { return []; } })());
const saveExpanded = () => { try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded])); } catch { /* storage blocked */ } };
const BUTTON = 'rounded px-2 py-0.5 text-white/80 hover:bg-white/15';
const BUTTON_ACTIVE = 'rounded bg-sky-500/40 px-2 py-0.5 text-white';
const ICON_PENCIL = icon('pencil', 'size-3.5');
const ICON_CLOSE = icon('close', 'size-3.5');

// transform mode / reset as icons (the German labels ran out of the panel); label as title + aria-label
const TRANSFORM_ICONS = {
    translate: icon('translate', 'size-4'),   // four-way arrow
    rotate: icon('rotate', 'size-4'),         // circular arrow
    scale: icon('scale', 'size-4'),           // small box growing to a large one
    lock: icon('lock', 'size-4'),             // locked part: closed padlock
    unlock: icon('lock-open', 'size-4'),
    reset: icon('reset', 'size-4'),           // arrow back to the origin
};
const ACTION_ICONS = {
    flip: icon('flip', 'size-4'),         // mirror axis between two triangles (section plane: other side)
    capture: icon('capture', 'size-4'),   // view finder (overwrite a view with the current camera)
    delete: icon('delete', 'size-4'),
    copy: icon('copy', 'size-4'),
    save: icon('save', 'size-4'),
    reset: icon('reset', 'size-4'),
};
// icon button: the label as tooltip and for screen readers
function actionButton(className, name, label, title = label) {
    const b = el('button', className + ICON_BUTTON);
    b.innerHTML = ACTION_ICONS[name];
    b.title = title;
    b.setAttribute('aria-label', label);
    return b;
}
const ICON_BUTTON = ' flex items-center justify-center px-1.5 py-1';

export class PropertiesPanel {
    /**
     * @param {HTMLElement} root
     * @param {object} ctx  { params (engine/panel-params.js – undo steps are recorded there: set(…, { undo })),
     *                        lights/cameraViews/… – commands of the areas }
     */
    constructor(root, ctx) {
        this.root = root;
        this.ctx = ctx;
        this.entry = null;
        this.fields = {};
        ctx.params.transform.onChange(() => this.refresh());
    }

    /**
     * @param {object|null} entry  the selected Scene Graph entry as plain data (viewer.js panelItem): { key, kind, name,
     *   owner (surface: the owning solid), parts, groups (multi-selection), sized (has a size), view ({ id, name, free,
     *   dirty }), viewIds (several cameras) } – everything else is asked by its key; ctx.item(key) gives it anew
     */
    show(entry) {
        this.entry = entry;
        this.fields = {};
        if (!entry) {
            this.root.hidden = true;
            this.root.replaceChildren();
            return;
        }
        this.root.hidden = false;
        const parts = [this._header(entry)];
        // Gaussian splats: no explosion – one cloud without parts (models added to a splat scene have it)
        const splats = !!this.ctx.splats?.(entry.key);
        if (entry.kind === 'node' || entry.kind === 'model') parts.push(...this._transformSection(true, true));
        // no explosion for a model of volumes only (VDB file)
        if (entry.kind === 'model' && !splats && !this.ctx.volumes?.only(entry.key)) parts.push(this._explodeRow());
        if (splats && (entry.kind === 'model' || entry.kind === 'node')) parts.push(...this._splatLookSection());
        if (this.ctx.volumes?.list(entry.key).length) parts.push(this._volumeSection(entry));
        if ((entry.kind === 'model' || entry.kind === 'node') && this.ctx.morphs?.list(entry.key).length) parts.push(...this._morphSection(entry));
        if (this.ctx.skeleton?.available(entry.key)) parts.push(...this._skeletonSection(entry));
        const instance = entry.kind === 'node' && this.ctx.instances?.info(entry.key);
        if (instance) parts.push(this._instanceRow(entry, instance));
        if (!splats && this.ctx.uvMapping?.available(entry.key)) parts.push(...this._mappingSection(entry));
        const bim = (entry.kind === 'node' || entry.kind === 'model') && this.ctx.bim?.(entry.key);
        if (bim) parts.push(this._bimSection(entry, bim));
        if (this.ctx.partQuality?.available(entry.key)) parts.push(this._qualityRow(entry));
        else if (entry.kind === 'light') parts.push(...this._lightSection(entry.key));
        else if (entry.key === 'lights' && this.ctx.lights) parts.push(...this._lightsFolderSection());
        else if (entry.kind === 'environment') parts.push(...this._environmentSection());
        else if (entry.kind === 'camera') parts.push(...this._camerasFolderSection());
        else if (entry.kind === 'view') parts.push(...this._viewSection(entry.view));
        else if (entry.kind === 'missing') parts.push(...this._missingSection(entry));
        else if (entry.kind === 'views') {
            // several saved views (Shift+click): delete them together
            const del = el('button', BUTTON, t('properties.view.deleteAll', { count: entry.viewIds.length }));
            del.onclick = () => this.ctx.cameraViews.removeMany(entry.viewIds);
            parts.push(el('div', 'mb-1.5 text-white/60', t('properties.view.multiHint')), del);
        }
        // splats with their captured light ignore lights and environment – said where those are edited
        if ((entry.kind === 'light' || entry.kind === 'environment' || entry.key === 'lights') && this.ctx.splatLook?.get()?.mode === 'baked') {
            parts.push(el('div', 'mt-1.5 text-white/40', t('properties.splatLook.bakedHint')));
        }
        else if (entry.kind === 'slicer') parts.push(...this._slicerSection());
        else if (entry.kind === 'surface') {
            parts.push(el('div', 'mb-1.5 text-white/60', t('properties.surface.hint')));
        }
        else if (entry.kind === 'selection') {
            const movable = this.ctx.params.transform.get().attached;
            const hidden = this.ctx.isHidden?.(entry.key);
            if (movable || hidden) parts.push(this._transformSection(true, true)[0]);   // only mode + reset (or the hint)
            const n = entry.groups;
            const count = n !== entry.parts
                ? t('properties.selection.partsWithGroups', { count: entry.parts, groups: n })
                : t('properties.selection.parts', { count: entry.parts });
            parts.push(el('div', 'mb-1.5 text-white/60', t('properties.selection.hint', { parts: count })
                + (movable || hidden ? '' : ' ' + t('properties.selection.noTransform'))));
        }
        this.root.replaceChildren(...parts);
        this.refresh();
        this.refreshCamera();
    }

    // the panel builds itself again after an own change: the entry's data read anew (a camera's unsaved state …)
    _rebuild() {
        // on the UI page of a remote engine: the engine shows the selection again (its message brings the values)
        if (this.ctx.reshow) { this.ctx.reshow(); return; }
        this.show(this.entry && (this.ctx.item?.(this.entry.key) ?? this.entry));
    }

    // Re-read values (e.g. after a gizmo drag); do not overwrite the focused field
    refresh() {
        const { values } = this.ctx.params.transform.get();
        if (!values) return;
        const set = (name, v) => {
            const el = this.fields[name];
            if (el && focusedIn(el) !== el) el.value = fmt(v);
        };
        values.position?.forEach((v, i) => set('p' + i, v));
        values.rotation?.forEach((v, i) => set('r' + i, v));
        values.scale?.forEach((v, i) => set('s' + i, v));
        if (this.fields.size) this.fields.size.textContent = formatSize(this.ctx.params.partSize(this.entry.key));
    }

    // IFC (BIM): class, name, GlobalId …, material, property sets and quantities – loaded from the web-ifc worker
    // on selection; scrollable (some BIM exporters elements have a dozen sets)
    _bimSection(entry, bim) {
        const box = el('div', 'mt-1.5 max-h-[40cqh] overflow-auto border-t border-white/10 pt-1.5 select-text');
        box.append(el('div', 'text-white/40', t('bim.props.loading')));
        bim.load().then(({ sections }) => {
            if (this.entry?.key !== entry.key) return;
            if (!sections.length) { box.replaceChildren(el('div', 'text-white/40', t('bim.props.none'))); return; }
            box.replaceChildren(...sections.map((sec, i) => {
                const details = document.createElement('details');
                details.className = 'mb-1';
                details.open = i === 0 || bim.openSections.has(sec.id || sec.title);
                details.ontoggle = () => { const k = sec.id || sec.title; if (details.open) bim.openSections.add(k); else bim.openSections.delete(k); };
                const title = sec.id ? t(`bim.props.sections.${sec.id}`) : sec.title;
                details.append(el('summary', 'cursor-pointer py-0.5 font-medium text-white/80', title));
                const grid = el('div', 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-2 pl-3');
                for (const [key, value] of sec.rows) {
                    const label = sec.id === 'general' ? (has(`bim.props.${key}`) ? t(`bim.props.${key}`) : key) : key;
                    const shown = key === 'class' ? classText(value) : value;
                    if (label == null) grid.append(el('div', 'col-span-2 break-words', String(shown)));
                    else grid.append(el('div', 'truncate text-white/50', label), el('div', 'break-words', String(shown)));
                    if (label != null) grid.lastChild.previousSibling.title = label;
                }
                details.append(grid);
                return details;
            }));
        }).catch(err => {
            if (err?.name === 'AbortError' || this.entry?.key !== entry.key) return;
            box.replaceChildren(el('div', 'text-red-300', t('bim.props.error', { message: err.message })));
        });
        return box;
    }

    _header(entry) {
        const h = el('div', 'mb-1.5 flex items-baseline justify-between gap-2');
        h.append(
            el('span', 'truncate font-medium', entry.name),
            el('span', 'shrink-0 truncate text-white/40', (entry.kind === 'surface' ? entry.owner : KIND_LABEL[entry.kind] && t(KIND_LABEL[entry.kind])) || ''),   // surface group: owning solid
        );
        return h;
    }

    _transformSection(withRotation, withScale = false) {
        // hidden: not editable (no gizmo, no fields)
        if (this.ctx.isHidden?.(this.entry.key)) return [el('div', 'mb-1.5 text-white/50', t('properties.transform.hiddenHint'))];
        const tf = this.ctx.params.transform, current = tf.get().mode;
        const modes = el('div', 'mb-1.5 flex gap-1');
        const iconButton = (className, icon, title, label) => {
            const b = el('button', className + ICON_BUTTON);
            b.innerHTML = icon;
            b.title = title;
            b.setAttribute('aria-label', label);
            return b;
        };
        const mk = mode => {
            const b = iconButton(current === mode ? BUTTON_ACTIVE : BUTTON, TRANSFORM_ICONS[mode],
                t(`properties.transform.modeTitle.${mode}`), t(`properties.transform.${mode}`));
            b.onclick = () => { tf.setMode(mode); this._rebuild(); };
            return b;
        };
        // locked (no moving, no materials dropped onto it): modes off, no fields – the lock button toggles it for this
        // part and everything below it
        const locked = !!this.ctx.lock?.isLocked(this.entry.key);
        modes.append(mk('translate'));
        if (withRotation) modes.append(mk('rotate'));
        if (withScale) modes.append(mk('scale'));
        if (locked) for (const b of modes.children) { b.disabled = true; b.classList.add('opacity-35', 'pointer-events-none'); }
        if (this.ctx.lock && (this.entry?.kind === 'node' || this.entry?.kind === 'model')) {
            const lock = iconButton(locked ? BUTTON_ACTIVE : BUTTON, TRANSFORM_ICONS[locked ? 'lock' : 'unlock'],
                t(locked ? 'properties.transform.unlockTitle' : 'properties.transform.lockTitle'), t(locked ? 'properties.transform.unlock' : 'properties.transform.lock'));
            lock.onclick = () => this.ctx.lock.set(this.entry.key, !locked);
            modes.append(lock);
        }
        if (locked) return [modes, el('div', 'mb-1.5 text-white/50', t('properties.transform.lockedHint'))];
        const reset = iconButton(BUTTON + ' ml-auto', TRANSFORM_ICONS.reset, t('properties.transform.reset'), t('properties.transform.reset'));
        reset.onclick = () => tf.reset();
        if (withRotation) modes.append(reset);

        // drag: one undo step per drag (merge)
        const rows = [modes, this._vectorRow(t('properties.transform.position'), 'p', (v, drag) => tf.set({ position: v }, { merge: drag }))];
        if (withRotation) rows.push(this._vectorRow(t('properties.transform.rotation'), 'r', (v, drag) => tf.set({ rotation: v }, { merge: drag })));
        if (withScale) rows.push(this._vectorRow(t('properties.transform.scaling'), 's', (v, drag) => tf.set({ scale: v }, { merge: drag })));
        if (withScale && this.entry?.sized) {
            const value = el('span', 'truncate tabular-nums text-white/80 select-text');
            this.fields.size = value;
            const row = this._row(t('properties.transform.size'), value);
            row.title = t('properties.transform.sizeTitle');
            rows.push(row);
        }
        return rows;
    }

    // Exploded view: strength live (dragging = raster preview, release = restart path tracing)
    _explodeRow() {
        const ex = this.ctx.params.explode;
        return this._rangeRow(t('properties.explode.label'), ex.get().target, 0, 2, 0.01, v => ex.set({ target: v }), {
            onStart: () => this.ctx.onExplodeDrag?.(true),
            onEnd: () => this.ctx.onExplodeDrag?.(false),
        });
    }

    // Morph targets (blend shapes) of the model/part: one slider per name; dragging = live (GPU), release =
    // baked once (path tracer, picking) + one undo step
    _morphSection(entry) {
        const api = this.ctx.morphs;
        const rows = [el('div', 'mt-2 mb-0.5 text-white/50', t('properties.morphs.title'))];
        for (const { name, value } of api.list(entry.key)) {
            let before = value;
            const row = this._rangeRow(name, value, 0, 1, 0.01, v => api.set(entry.key, name, v), { onStart: () => { before = api.get(entry.key, name); } });
            const [range, num] = row.querySelectorAll('input');
            range.addEventListener('change', () => api.end(entry.key, name, before));
            num.addEventListener('focus', () => { before = api.get(entry.key, name); });
            num.addEventListener('change', () => api.end(entry.key, name, before));
            rows.push(row);
        }
        const reset = el('button', BUTTON + ' mt-1', t('properties.morphs.reset'));
        reset.onclick = () => { api.reset(entry.key); this._rebuild(); };
        rows.push(reset);
        return rows;
    }

    // Skeleton of a skinned model: show bones + joints, the clicked joint (its gizmo: E rotate, W move), pose reset
    _skeletonSection(entry) {
        const api = this.ctx.skeleton;
        const shown = api.shown(entry.key);
        const rows = [el('div', 'mt-2 mb-0.5 text-white/50', t('properties.skeleton.title'))];
        rows.push(this._checkRow(t('properties.skeleton.show'), t('properties.skeleton.showTitle'), shown, v => { api.show(entry.key, v); this._rebuild(); }));
        if (shown) {
            const joint = api.joint();
            rows.push(el('div', 'mb-1 truncate text-white/60', joint ? t('properties.skeleton.joint', { name: joint }) : t('properties.skeleton.hint')));
        }
        rows.push(...this._poseList(entry));
        const buttons = el('div', 'mt-1 flex flex-wrap gap-1');
        const save = el('button', BUTTON, t('properties.skeleton.savePose'));
        save.title = t('properties.skeleton.savePoseTitle');
        save.onclick = () => { this._renaming = api.save(entry.key); this._rebuild(); };
        buttons.append(save);
        if (api.posed(entry.key)) {
            const reset = el('button', BUTTON, t('properties.skeleton.reset'));
            reset.onclick = () => api.reset(entry.key);
            buttons.append(reset);
        }
        rows.push(buttons);
        return rows;
    }

    // poses of the file and own ones: click = apply (the last applied one is marked while nothing moved); own ones can
    // be renamed (pencil, or right after saving) and deleted
    _poseList(entry) {
        const api = this.ctx.skeleton;
        const poses = api.poses(entry.key);
        if (!poses.length) return [];
        const list = el('div', 'mt-1 flex flex-col gap-0.5');
        for (const pose of poses) {
            const row = el('div', 'flex min-w-0 items-center gap-1');
            if (pose.user && this._renaming === pose.id) {
                const name = el('input', INPUT.replace('text-right', 'text-left') + ' min-w-0 flex-1');
                name.type = 'text';
                name.value = pose.name;
                let done = false;
                const finish = ok => {
                    if (done) return;
                    done = true;
                    this._renaming = null;
                    if (ok) api.rename(entry.key, pose.id, name.value);
                    this._rebuild();
                };
                name.addEventListener('keydown', e => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
                name.addEventListener('blur', () => finish(true));
                row.append(name);
                list.append(row);
                requestAnimationFrame(() => { name.focus(); name.select(); });
                continue;
            }
            const use = el('button', (pose.active ? BUTTON_ACTIVE : BUTTON) + ' min-w-0 flex-1 truncate text-left', pose.name);
            use.title = t(pose.user ? 'properties.skeleton.applyPose' : 'properties.skeleton.applyFilePose', { name: pose.name });
            use.onclick = () => api.apply(entry.key, pose.id);
            row.append(use);
            if (pose.user) {
                const rename = el('button', BUTTON + ' shrink-0 px-1');
                rename.innerHTML = ICON_PENCIL;
                rename.title = rename.ariaLabel = t('properties.skeleton.renamePose');
                rename.onclick = () => { this._renaming = pose.id; this._rebuild(); };
                const remove = el('button', BUTTON + ' shrink-0 px-1');
                remove.innerHTML = ICON_CLOSE;
                remove.title = remove.ariaLabel = t('properties.skeleton.deletePose');
                remove.onclick = () => api.remove(entry.key, pose.id);
                row.append(rename, remove);
            }
            list.append(row);
        }
        return [el('div', 'mt-1.5 text-white/40', t('properties.skeleton.poses')), list];
    }

    // Gaussian splats: lighting (as captured / relit as a surface / as a volume) and override material – a material
    // dropped onto the splats gives its base values (colour, metal, roughness, glow), editable here
    _splatLookSection() {
        const api = this.ctx.splatLook;
        const look = api?.get();
        if (!look) return [];
        const rows = [el('div', 'mt-2 mb-0.5 text-white/50', t('properties.splatLook.title'))];
        const mode = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
        for (const m of ['baked', 'surface', 'volume']) mode.append(new Option(t(`properties.splatLook.modes.${m}`), m));
        mode.value = look.mode;
        mode.title = t('properties.splatLook.modeTitle');
        mode.onchange = () => api.set({ mode: mode.value });
        rows.push(this._row(t('properties.splatLook.mode'), mode));
        const mat = look.material;
        if (!mat) {
            rows.push(el('div', 'mb-1 text-white/40', t('properties.splatLook.dropHint')));
            return rows;
        }
        const update = (key, v) => api.set({ material: { ...api.get().material, [key]: v } }, { mergeKey: `splat-look-${key}` });
        const name = el('span', 'min-w-0 flex-1 truncate text-white/80', mat.name || t('properties.splatLook.material'));
        const remove = el('button', BUTTON, t('properties.splatLook.remove'));
        remove.title = t('properties.splatLook.removeTitle');
        remove.onclick = () => api.set({ material: null });
        rows.push(this._row(t('properties.splatLook.material'), name, remove));
        rows.push(this._row(t('properties.splatLook.color'), colorField(mat.color, { onInput: v => update('color', v) })));
        rows.push(this._rangeRow(t('properties.splatLook.metalness'), mat.metalness, 0, 1, 0.01, v => update('metalness', v)));
        rows.push(this._rangeRow(t('properties.splatLook.roughness'), mat.roughness, 0, 1, 0.01, v => update('roughness', v)));
        const detail = this._rangeRow(t('properties.splatLook.detail'), mat.detail ?? 1, 0, 2, 0.01, v => update('detail', v));
        detail.title = t('properties.splatLook.detailTitle');
        rows.push(detail);
        rows.push(this._row(t('properties.splatLook.emissive'), colorField(mat.emissive, { onInput: v => update('emissive', v) })));
        rows.push(this._rangeRow(t('properties.splatLook.emissiveIntensity'), mat.emissiveIntensity ?? 1, 0, 20, 0.05, v => update('emissiveIntensity', v)));
        return rows;
    }

    // grid volumes of a model (smoke, clouds, fire – VDB files, pbrt media): density, colour, anisotropy, glow; the look
    // module loads with the first such panel (the rows appear then)
    _volumeSection(entry) {
        const api = this.ctx.volumes;
        const box = el('div');
        const fill = () => {
            const volumes = api.list(entry.key);   // [{ name, look (null until the look module is loaded) }]
            const rows = [];
            for (const [i, volume] of volumes.entries()) {
                const { look } = volume;
                if (!look) continue;
                const key = name => `volume-${name}-${i}-${entry.key}`;
                const set = name => v => api.set(entry.key, i, { [name]: v }, { mergeKey: key(name) });
                const title = volumes.length > 1 ? t('properties.volume.titleNamed', { name: volume.name }) : t('properties.volume.title');
                rows.push(el('div', 'mt-2 mb-0.5 text-white/50', title));
                const density = this._rangeRow(t('properties.volume.density'), look.density, 0, 10, 0.01, set('density'), this._dragHooks());
                density.title = t('properties.volume.densityTitle');
                rows.push(density);
                const color = this._row(t('properties.volume.color'), colorField(look.color, { onInput: set('color') }));
                color.title = t('properties.volume.colorTitle');
                rows.push(color);
                const g = this._rangeRow(t('properties.volume.anisotropy'), look.anisotropy, -0.95, 0.95, 0.01, set('anisotropy'), this._dragHooks());
                g.title = t('properties.volume.anisotropyTitle');
                rows.push(g);
                if (look.emissive) {
                    const glow = this._rangeRow(t('properties.volume.emission'), look.emission, 0, 10, 0.05, set('emission'), this._dragHooks());
                    glow.title = t('properties.volume.emissionTitle');
                    rows.push(glow);
                }
                if (look.blackbody) {
                    const temperature = this._rangeRow(t('properties.volume.temperature'), look.temperature, 800, 6000, 10, set('temperature'), this._dragHooks());
                    temperature.title = t('properties.volume.temperatureTitle');
                    rows.push(temperature);
                }
            }
            box.replaceChildren(...rows);
        };
        if (api.list(entry.key).every(v => v.look)) fill();
        else api.load().then(() => { if (this.entry?.key === entry.key) fill(); }).catch(err => console.warn('[Volumes] panel', err));
        return box;
    }

    // Tessellation quality of the part (STEP); empty = as parent or global
    _qualityRow(entry) {
        const pq = this.ctx.partQuality;
        const select = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
        select.title = t('properties.quality.title');
        select.append(new Option(t('properties.quality.inherited', { quality: t(`tessellation.quality.${pq.inherited(entry.key)}`) }), ''));
        for (const q of pq.presets) select.append(new Option(t(`tessellation.quality.${q}`), q));
        select.value = pq.get(entry.key);
        select.onchange = () => pq.set(entry.key, select.value);
        return this._row(t('properties.quality.label'), select);
    }

    // a light (scene-lights.js): name, strength, colour; spot: cone, edge, size; area: width/height; raster shadow;
    // target (spot, area); copy / delete. The ambient light: strength and colour only. Values: params.light by its key.
    _lightSection(key) {
        const api = this.ctx.lights, params = this.ctx.params.light;
        const light = params.get(key);
        const { kind } = light;
        // undo-tracked setter of one parameter
        // a parameter changed with an undo step (recorded by the engine – engine/panel-params.js)
        const tracked = (label, mergeKey, name) => v => params.set(key, { [name]: v }, { undo: { label, mergeKey } });
        const rows = [];
        if (!light.ambient) {
            const name = el('input', INPUT.replace('text-right', 'text-left'));
            name.type = 'text';
            name.value = light.name;
            name.addEventListener('change', () => api.rename(key, name.value.trim() || params.get(key).name));
            name.addEventListener('keydown', e => { if (e.key === 'Enter') name.blur(); });
            rows.push(this._row(t('properties.light.name'), name), el('div', 'mb-1 text-white/40', t(`properties.light.kinds.${kind}`)));
            rows.push(...this._transformSection(false));
        }
        const strength = this._rangeRow(t('properties.light.intensity'), light.strength, 0, 10, 0.05,
            tracked(t('properties.light.undo.intensity'), 'light-intensity:' + key, 'strength'), this._dragHooks());
        if (kind !== 'directional' && kind !== 'ambient') strength.title = t('properties.light.strengthTitle');
        rows.push(strength);
        const color = colorField(light.color, { onInput: tracked(t('properties.light.undo.color'), 'light-color:' + key, 'color') });
        rows.push(this._row(t('properties.light.color'), color));
        const size = this.ctx.sceneSize?.() || 1000;
        // one number field, dragged sideways like the others
        const number = (label, name, perPixel, min, title = '') => {
            const input = el('input', INPUT);
            input.type = 'number';
            input.step = 'any';
            input.value = fmt(light[name]);
            if (title) input.title = title;
            const set = v => params.set(key, { [name]: Math.max(v, min) }, { undo: { label, mergeKey: `light-${name}:${key}` } });
            input.addEventListener('change', () => set(Number(input.value) || 0));
            draggable(input, { perPixel: () => perPixel, min, onDrag: v => set(v), onStart: () => this.ctx.onSliderDrag?.(true), onEnd: () => this.ctx.onSliderDrag?.(false) });
            return this._row(label, input);
        };
        if (kind === 'ies') {
            // profile: own ones or the loaded .ies file (its name); load another file
            const { ies } = light;
            const profile = el('select', SELECT);
            for (const id of api.iesProfiles) profile.append(new Option(t(`properties.light.iesProfiles.${id}`), id));
            if (ies.file) profile.append(new Option(ies.name || t('properties.light.iesFile'), '__file'));
            if (ies.edited) profile.append(new Option(t('properties.light.iesEdited'), '__curve'));
            profile.value = ies.edited ? '__curve' : ies.file ? '__file' : ies.id;
            profile.title = t('properties.light.iesTitle');
            profile.onchange = () => { if (!profile.value.startsWith('__')) api.setIes(key, { id: profile.value }); };
            const load = el('button', BUTTON + ' shrink-0', t('properties.light.iesLoad'));
            load.title = t('properties.light.iesLoadTitle');
            load.onclick = () => api.pickIes(key);
            const edit = el('button', BUTTON + ' mb-1', t('properties.light.iesEdit'));
            edit.title = t('properties.light.iesEditTitle');
            edit.onclick = () => api.editIes(key);
            rows.push(this._row(t('properties.light.iesProfile'), profile, load), this._row('', edit));
        }
        if (kind === 'spot') {
            rows.push(this._rangeRow(t('properties.light.angle'), light.angle, 1, 89, 0.5, tracked(t('properties.light.undo.angle'), 'light-angle:' + key, 'angle'), this._dragHooks()));
            rows.push(this._rangeRow(t('properties.light.penumbra'), light.penumbra, 0, 1, 0.01, tracked(t('properties.light.undo.penumbra'), 'light-penumbra:' + key, 'penumbra'), this._dragHooks()));
        }
        if (light.spot) rows.push(number(t('properties.light.radius'), 'radius', size / 1000, 0, t('properties.light.radiusTitle')));
        if (light.area) {
            rows.push(number(t('properties.light.width'), 'width', size / 500, size * 1e-4));
            rows.push(number(t('properties.light.height'), 'height', size / 500, size * 1e-4));
        }
        if (light.shadow && kind !== 'ambient') {
            rows.push(this._checkRow(t('properties.light.shadow'), t('properties.light.shadowTitle'), light.castShadow,
                v => { params.set(key, { castShadow: v }, { undo: { label: t('properties.light.undo.shadow') } }); this._rebuild(); }));
        } else if (light.area) {
            rows.push(el('div', 'mb-1 text-white/40', t('properties.light.areaShadowHint')));
        }
        if (light.area) {
            rows.push(this._checkRow(t('properties.light.opaque'), t('properties.light.opaqueTitle'), light.opaque,
                v => { params.set(key, { opaque: v }, { undo: { label: t('properties.light.undo.opaque') } }); this._rebuild(); }));
        }
        if (light.spot || light.area) {
            const target = this._vectorRow(t('properties.light.target'), 'lt', v => setTarget(JSON.stringify(v)));
            const setTarget = v => {
                const value = JSON.parse(v);
                params.set(key, { target: value }, { undo: { label: t('properties.light.undo.target'), mergeKey: 'light-target:' + key } });
                value.forEach((x, i) => { if (this.fields['lt' + i] && focusedIn(this.fields['lt' + i]) !== this.fields['lt' + i]) this.fields['lt' + i].value = fmt(x); });
            };
            light.target.forEach((x, i) => { this.fields['lt' + i].value = fmt(x); });
            target.title = t('properties.light.targetTitle');
            rows.push(target);
        }
        if (!light.ambient) {
            const button = (icon, label, title, onClick, extra = '') => {
                const b = actionButton(BUTTON + extra, icon, label, title);
                b.onclick = onClick;
                return b;
            };
            const buttons = el('div', 'mt-1 flex flex-wrap gap-1');
            buttons.append(
                button('copy', t('properties.light.copy'), t('properties.light.copyTitle'), () => api.duplicate(key)),
                button('delete', t('properties.light.delete'), t('properties.light.deleteTitle'), () => api.remove(key), ' ml-auto hover:text-red-300'),
            );
            rows.push(buttons);
        }
        return rows;
    }

    // Lights folder: add a light of a kind (scene-lights.js)
    _lightsFolderSection() {
        const api = this.ctx.lights;
        const add = el('select', SELECT);
        add.append(new Option(t('properties.light.add'), ''));
        for (const kind of api.kinds) add.append(new Option(t(`properties.light.kinds.${kind}`), kind));
        add.title = t('properties.light.addTitle');
        add.onchange = () => { const kind = add.value; add.value = ''; if (kind) api.add(kind); };
        return [this._row(t('properties.light.addLabel'), add), el('div', 'mt-1 text-white/40', t('properties.light.folderHint'))];
    }

    // preview of the current HDRI over the panel width (canvas; the picture with intensity, light boost and rotation
    // comes from the engine – params.environment.preview; the viewer redraws it on every environment change, also live while the HDRI
    // editor renders); own HDRIs: pencil at the top right opens the HDRI editor
    _hdriPreview(env) {
        const wrap = el('div', 'relative mb-1.5');
        const canvas = el('canvas', 'block aspect-[2/1] w-full rounded bg-black/40 ring-1 ring-white/10');
        canvas.title = t('properties.environment.previewTitle');
        wrap.append(canvas);
        this.fields.hdriPreview = canvas;
        // copyright holder from the HDRI file's metadata (EXR owner/copyright/comments, HDR header) – only if present,
        // updated with the preview (refreshEnvironmentPreview)
        const badge = el('div', 'absolute bottom-1.5 left-1.5 max-w-[calc(100%-0.75rem)] truncate rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white/85 backdrop-blur-sm');
        badge.hidden = true;
        wrap.append(badge);
        this.fields.hdriCredit = badge;
        const editor = this.ctx.hdriEditor;
        const ownId = editor && env.hdri?.startsWith(editor.prefix) ? env.hdri.slice(editor.prefix.length) : null;
        if (ownId) {
            const edit = el('button', `absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded backdrop-blur-sm ${editor.isOpen(ownId) ? 'bg-sky-500/70 text-white' : 'bg-black/55 text-white/85 hover:bg-black/75 hover:text-white'}`);
            edit.innerHTML = ICON_PENCIL;
            edit.title = t('properties.environment.editHdriTitle');
            edit.onclick = () => editor.edit(ownId);
            wrap.append(edit);
        }
        requestAnimationFrame(() => this.refreshEnvironmentPreview());   // after layout (canvas size)
        return wrap;
    }

    /** environment changed (texture, intensity, light boost, rotation): redraw the preview if it is shown */
    refreshEnvironmentPreview() {
        const canvas = this.fields?.hdriPreview;
        if (!canvas?.isConnected) return;
        const params = this.ctx.params.environment;
        // in device pixels of its CSS size (sharp on HiDPI)
        const r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
        const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(w / 2));
        const image = params.preview(w, h);
        if (image) {
            if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
            canvas.getContext('2d').putImageData(image, 0, 0);
        }
        const badge = this.fields.hdriCredit, credit = params.get().credit;
        if (badge) {
            badge.hidden = !credit;
            badge.textContent = credit ? `© ${credit}` : '';
            badge.title = credit ? t('properties.environment.creditTitle', { credit }) : '';
        }
    }

    _environmentSection() {
        const params = this.ctx.params.environment;
        const env = params.get();
        // undo-tracked setter of one parameter
        const tracked = (label, mergeKey, key) => v => params.set({ [key]: v }, { undo: { label, mergeKey } });
        const rows = [
            this._hdriPreview(env),
            this._hdriRow(env),
            this._rangeRow(t('properties.environment.intensity'), env.intensity, 0, 3, 0.05, tracked(t('properties.environment.undo.intensity'), 'env-intensity', 'intensity'),
                this._dragHooks()),
            // light energy on the model without brightening the visible HDRI
            this._rangeRow(t('properties.environment.lightBoost'), env.lightBoost, 0, 5, 0.05, tracked(t('properties.environment.undo.lightBoost'), 'env-light-boost', 'lightBoost'),
                this._dragHooks()),
            this._rangeRow(t('properties.environment.rotation'), Math.round(env.rotation), -180, 180, 1, tracked(t('properties.environment.undo.rotation'), 'env-rotation', 'rotation'),
                this._dragHooks()),
            // mirrored panorama (a scene from a renderer that reads it the other way round) – not for the procedural studio
            env.hdri && env.canMirror && this._checkRow(t('properties.environment.mirror'), t('properties.environment.mirrorTitle'), env.mirror, v => {
                tracked(t('properties.environment.undo.mirror'), null, 'mirror')(v);
            }),
            ...this._backgroundRows(env),
        ];
        // ground shadow, flattened ground, reflection, bad weather: each a collapsible section with its sliders
        // (sliders of a section that is off stay reachable, dimmed). Size + softness = soft edge of the ground disc –
        // also for reflection and puddles. Reflection and bad weather only in HQ (path tracer).
        const range = (key, label, undo, mergeKey, min, max, step) =>
            this._rangeRow(t(label), env[key], min, max, step, tracked(t(undo), mergeKey, key), this._dragHooks());
        const section = (id, key, build) => rows.push(...this._section(id, t(`properties.environment.${key}`), t(`properties.environment.${key}Title`), env[key], v => {
            tracked(t(`properties.environment.undo.${key}`), null, key)(v);
            this._rebuild();
        }, build));
        section('env-ground', 'ground', () => [
            range('groundRadius', 'properties.environment.size', 'properties.environment.undo.size', 'env-ground-size', 0.001, 10, 0.001),
            range('groundSoftness', 'properties.environment.softness', 'properties.environment.undo.softness', 'env-ground-softness', 0, 1, 0.01),
            // colour bleeding (HQ): light of the model onto the ground
            range('groundBounce', 'properties.environment.bounce', 'properties.environment.undo.bounce', 'env-ground-bounce', 0, 3, 0.01),
            // off: shadows of the lamps only, the HDRI's light unshadowed (HQ – a MAX Matte/Shadow floor)
            this._checkRow(t('properties.environment.envShadow'), t('properties.environment.envShadowTitle'), env.groundEnvShadow,
                v => tracked(t('properties.environment.undo.envShadow'), null, 'groundEnvShadow')(v)),
            // reflections see the ground in the backdrop's colour (HQ – a MAX Matte/Shadow floor), else the HDRI below the horizon
            !env.background && this._checkRow(t('properties.environment.reflectBackdrop'), t('properties.environment.reflectBackdropTitle'), env.groundReflectBackdrop,
                v => tracked(t('properties.environment.undo.reflectBackdrop'), null, 'groundReflectBackdrop')(v)),
        ].filter(Boolean));
        // flattened ground: HDRI height, floor height (distortion), sphere size (= where the floor ends)
        section('env-dome', 'dome', () => [
            range('domeShift', 'properties.environment.height', 'properties.environment.undo.height', 'env-dome-shift', -0.5, 0.9, 0.01),
            range('groundHeight', 'properties.environment.floorHeight', 'properties.environment.undo.floorHeight', 'env-floor-height', 0.05, 5, 0.01),
            range('domeRadius', 'properties.environment.sphere', 'properties.environment.undo.sphere', 'env-dome-size', 1, 50, 0.5),
        ]);
        section('env-reflection', 'reflection', () => [
            range('reflectionStrength', 'properties.environment.reflectionStrength', 'properties.environment.undo.reflectionStrength', 'env-refl-strength', 0, 1, 0.01),
            range('reflectionBlur', 'properties.environment.reflectionBlur', 'properties.environment.undo.reflectionBlur', 'env-refl-blur', 0, 1, 0.01),
        ]);
        section('env-wet', 'wet', () => [
            range('puddles', 'properties.environment.puddles', 'properties.environment.undo.puddles', 'env-puddles', 0, 1, 0.01),
            range('puddleSize', 'properties.environment.puddleSize', 'properties.environment.undo.puddleSize', 'env-puddle-size', 0.05, 3, 0.01),
        ]);
        return rows.filter(Boolean);
    }

    // Volumetric light shafts (volume-shafts.js, all view modes): strength/reach/focus; source = brightest point
    _shaftsSection() {
        const lens = this.ctx.params.lens;
        const sh = lens.get('shafts');
        const set = (label, key, mergeKey) => v => lens.set('shafts', { [key]: v }, { undo: { label, mergeKey } });
        return this._section('shafts', t('properties.lens.shafts'), t('properties.lens.shaftsTitle'), sh.enabled, v => {
            set(t('properties.lens.undo.shafts'), 'enabled')(v);
            this._rebuild();
        }, () => {
            const length = this._rangeRow(t('properties.lens.length'), sh.length, 0, 1, 0.01, set(t('properties.lens.undo.shaftsLength'), 'length', 'shafts-length'));
            length.title = t('properties.lens.shaftsLengthTitle');
            const focus = this._rangeRow(t('properties.lens.shaftsFocus'), sh.focus, 0, 0.95, 0.01, set(t('properties.lens.undo.shaftsFocus'), 'focus', 'shafts-focus'));
            focus.title = t('properties.lens.shaftsFocusTitle');
            return [
                this._rangeRow(t('properties.lens.strength'), sh.strength, 0, 3, 0.01, set(t('properties.lens.undo.shaftsStrength'), 'strength', 'shafts-strength')),
                length,
                focus,
            ];
        });
    }

    // HDRI choice: procedural studio, a file from public/hdr or an own HDRI of the HDRI editor (+ new / edit)
    // Background: the HDRI, a gradient (radial: centre → edge, linear: top → bottom) or one colour – colours shown as picked
    // (viewer.js backdropLook); env.backdrop null = the built-in dark vignette (shown as the default gradient)
    _backgroundRows(env) {
        const params = this.ctx.params.environment;
        const DEFAULT = { type: 'radial', colors: ['#3a3a3a', '#000000'] };
        const read = () => { const v = params.get(); return { background: v.background, backdrop: v.backdrop }; };
        // one undo step per change (colour drags merge – recorded by the engine): mutate(draft) changes { background, backdrop }
        const change = (mutate, mergeKey = null, redraw = false) => {
            const draft = read();
            mutate(draft);
            params.set(draft, { undo: { label: t('properties.environment.undo.background'), mergeKey } });
            if (redraw) this._rebuild();
        };
        const gradient = env.backdrop && env.backdrop.type !== 'solid' ? env.backdrop : DEFAULT;
        const mode = env.background ? 'hdri' : env.backdrop?.type === 'solid' ? 'color' : 'gradient';
        const select = (value, options, onChange) => {
            const s = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
            for (const [v, label] of options) s.append(new Option(label, v));
            s.value = value;
            s.onchange = () => onChange(s.value);
            return s;
        };
        const modes = ['hdri', 'gradient', 'color'].map(m => [m, t(`properties.environment.backgroundModes.${m}`)]);
        const look = () => this.ctx.currentLook?.();   // colours look as picked with the current tone curve + exposure
        const modeSelect = select(mode, modes, m => change(d => {
            d.background = m === 'hdri';
            if (m === 'color') d.backdrop = d.backdrop?.type === 'solid' ? d.backdrop : { type: 'solid', colors: ['#ffffff'], look: look() };
            else if (m === 'gradient' && d.backdrop?.type === 'solid') d.backdrop = null;
        }, null, true));
        modeSelect.title = t('properties.environment.backgroundTitle');
        const rows = [this._row(t('properties.environment.background'), modeSelect)];
        const colour = (label, i, value) => {
            const field = colorField(value, {
                title: t('properties.environment.backgroundColorTitle'),
                onInput: hex => change(d => {
                    const b = d.backdrop ?? { ...DEFAULT, colors: [...DEFAULT.colors] };
                    const colors = [...b.colors];
                    colors[i] = hex;
                    d.backdrop = { type: b.type, colors, look: look() };
                }, `env-backdrop-${i}`),
            });
            return this._row(label, field);
        };
        if (mode === 'gradient') {
            const shapes = ['radial', 'linear'].map(v => [v, t(`properties.environment.gradientShapes.${v}`)]);
            rows.push(this._row(t('properties.environment.gradientShape'), select(gradient.type, shapes, type => change(d => { d.backdrop = { type, colors: [...gradient.colors], look: d.backdrop?.look ?? look() }; }, null, true))));
            const linear = gradient.type === 'linear';
            rows.push(colour(t(linear ? 'properties.environment.gradientTop' : 'properties.environment.gradientInner'), 0, gradient.colors[0]));
            rows.push(colour(t(linear ? 'properties.environment.gradientBottom' : 'properties.environment.gradientOuter'), 1, gradient.colors[1]));
        } else if (mode === 'color') {
            rows.push(colour(t('properties.environment.backgroundColor'), 0, env.backdrop.colors[0]));
        }
        return rows;
    }

    _hdriRow(env) {
        const select = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
        select.title = t('properties.environment.hdriTitle');
        select.append(new Option(t('properties.environment.studio'), ''));
        for (const file of env.hdris) select.append(new Option(file.replace(/\.(hdr|exr)$/i, ''), file));
        const editor = this.ctx.hdriEditor;
        const own = editor?.list() ?? [];
        if (own.length) {
            const group = el('optgroup');
            group.label = t('properties.environment.ownHdris');
            for (const doc of own) group.append(new Option(doc.name, editor.prefix + doc.id));
            select.append(group);
        }
        // last entries: new own HDRI in the HDRI editor (studio template), one from an HDRI editor file (.hdri.json)
        const NEW = '\u0000new', LOAD = '\u0000load';
        if (editor) {
            for (const [value, label, title] of [[NEW, 'newHdri', 'newHdriTitle'], [LOAD, 'loadHdri', 'loadHdriTitle']]) {
                const opt = new Option(t(`properties.environment.${label}`), value);
                opt.title = t(`properties.environment.${title}`);
                select.append(opt);
            }
        }
        select.value = env.hdri;
        select.onchange = async () => {
            const previous = this.ctx.params.environment.get().hdri, next = select.value;
            if (next === NEW) { select.value = previous; editor.create(); return; }
            if (next === LOAD) { select.value = previous; editor.load(); return; }
            // loading/decoding progress: status monitor bottom left (environment.select); failing: a message
            await this.ctx.params.environment.select(next, { undo: { label: t('properties.environment.undo.hdri') } });
        };
        const wrap = el('div');
        wrap.append(this._row(t('properties.environment.hdri'), select));
        return wrap;
    }

    _slicerSection() {
        const tf = this.ctx.params.transform;
        const slicer = this.ctx.params.slicer, state = slicer.get();
        const axes = el('div', 'mb-1.5 flex gap-1');
        // cut perpendicular to the axis (rotation of the plane, whose normal = local Z axis)
        for (const [label, rot] of [['X', [0, 90, 0]], ['Y', [-90, 0, 0]], ['Z', [0, 0, 0]]]) {
            const b = el('button', BUTTON, label);
            b.title = t('properties.slicer.axisTitle', { axis: label });
            b.onclick = () => tf.set({ rotation: rot });
            axes.append(b);
        }
        const flip = actionButton(BUTTON + ' ml-auto', 'flip', t('properties.slicer.flip'));
        flip.onclick = () => slicer.flip({ undo: { label: t('properties.slicer.undo.flip') } });
        axes.append(flip);

        const setCapColor = v => slicer.set({ capColor: v }, { undo: { label: t('properties.slicer.undo.capColor'), mergeKey: 'slicer-color' } });
        const color = colorField(state.capColor, { onInput: setCapColor });

        const rows = [this._row(t('properties.slicer.axis'), axes), ...this._transformSection(true), this._row(t('properties.slicer.capColor'), color)];
        if (!state.enabled) rows.push(el('div', 'mt-1 text-white/40', t('properties.slicer.inactiveHint')));
        else rows.push(el('div', 'mt-1 text-white/40', t('properties.slicer.activeHint')));
        return rows;
    }

    // a camera (viewer.js cameraViews): the free camera – "+ Camera"; an own one – name, "not saved" with Save / Reset,
    // delete; below the settings of the camera looked through (position, angle, depth of field – change it unsaved)
    _viewSection(view) {
        const api = this.ctx.cameraViews;
        const button = (name, label, title, onClick, extra = '') => {
            const b = actionButton(BUTTON + extra, name, label, title);
            b.onclick = onClick;
            return b;
        };
        // the camera looked through – its pose, angle, depth of field and picture (saved with it)
        const settings = [...this._cameraSection().slice(1), ...this._lookSection(), ...this._developSection(), ...this._lensSection(), ...this._styleSection()];
        if (view.free) {
            const add = el('button', BUTTON + ' mb-1', t('properties.view.save'));
            add.title = t('properties.view.saveTitle');
            add.onclick = () => api.save();
            return [el('div', 'mb-1.5 text-white/50', t('properties.view.freeHint')), add, ...settings];
        }
        const name = el('input', INPUT.replace('text-right', 'text-left'));
        name.type = 'text';
        name.value = view.name;
        name.addEventListener('change', () => api.rename(view.id, name.value.trim() || view.name));
        name.addEventListener('keydown', e => { if (e.key === 'Enter') name.blur(); });
        const save = button('save', t('properties.view.overwrite'), t('properties.view.overwriteTitle'), () => api.overwrite(view.id));
        const reset = button('reset', t('properties.view.reset'), t('properties.view.resetTitle'), () => api.reset(view.id));
        const buttons = el('div', 'mt-1 mb-1.5 flex flex-wrap gap-1');
        buttons.append(save, reset,
            button('delete', t('properties.view.delete'), t('properties.view.deleteTitle'), () => api.remove(view.id), ' ml-auto hover:text-red-300'));
        const state = el('div');
        Object.assign(this.fields, { viewState: state, viewSave: save, viewReset: reset });
        this._paintViewState(view);   // (not connected yet – refreshViewState would skip it)
        return [this._row(t('properties.view.name'), name), state, buttons, ...settings];
    }

    /** a camera became unsaved / saved again ({ dirty }): hint and Save/Reset buttons (the rest of the panel stays) */
    refreshViewState(view) {
        if (this.fields.viewState?.isConnected) this._paintViewState(view);
    }

    _paintViewState(view) {
        const { viewState: state, viewSave: save, viewReset: reset } = this.fields;
        state.className = view.dirty ? 'text-amber-300/90' : 'text-white/40';
        state.textContent = t(view.dirty ? 'properties.view.unsavedHint' : 'properties.view.hint');
        for (const b of [save, reset]) {
            b.disabled = !view.dirty;
            b.classList.toggle('opacity-40', !view.dirty);
            b.classList.toggle('pointer-events-none', !view.dirty);
        }
    }

    // "Camera" folder: only adding a camera (like the lights); the settings are in each camera
    _camerasFolderSection() {
        const add = el('button', BUTTON + ' mb-1', t('properties.view.save'));
        add.title = t('properties.view.saveTitle');
        add.onclick = () => this.ctx.cameraViews.save();
        return [add, el('div', 'text-white/40', t('properties.view.folderHint'))];
    }

    // model whose file (or .bin) is missing: relink in the asset window or remove it from the scene
    _missingSection(entry) {
        const api = this.ctx.missingModels;
        const relink = el('button', BUTTON, t('properties.missing.relink'));
        relink.onclick = () => api.relink(entry.key);
        const remove = el('button', BUTTON, t('properties.missing.remove'));
        remove.onclick = () => api.remove(entry.key);
        const buttons = el('div', 'mt-1 flex flex-wrap gap-1');
        buttons.append(relink, remove);
        return [el('div', 'text-white/50', t('properties.missing.hint')), buttons];
    }

    _cameraSection() {
        const camera = this.ctx.params.camera, params = this.ctx.params.dof, dof = params.get();
        // position + rotation (orbit camera: moving keeps the view direction, rotation X = tilt, Y = pan;
        // roll Z is shown only – the orbit controls keep the camera level)
        const position = this._vectorRow(t('properties.camera.position'), 'cp', v => camera.set({ position: v }));
        const rotation = this._vectorRow(t('properties.camera.rotation'), 'cr', v => camera.set({ rotation: v }));
        this.fields.cr2.title = t('properties.camera.rollHint');
        // save the current view (appears below "Camera" in the Scene Graph)
        const save = el('button', BUTTON + ' mb-1', t('properties.view.save'));
        save.title = t('properties.view.saveTitle');
        save.onclick = () => this.ctx.cameraViews.save();
        // view angle: above PERSPECTIVE_LIMIT the picture continues as a fisheye (fisheye.js)
        // down to the nearly orthographic side views; follows their transition (refreshCamera)
        const fov = this._rangeRow(t('properties.camera.fov'), camera.get().fov, MIN_VIEW_ANGLE, MAX_VIEW_ANGLE, 1, v => camera.set({ fov: v }, { undo: { label: t('properties.camera.undo.fov'), mergeKey: 'camera-fov' } }), this._dragHooks());
        fov.title = t('properties.camera.fovTitle', { limit: PERSPECTIVE_LIMIT });
        [this.fields.fovRange, this.fields.fovNum] = fov.querySelectorAll('input');
        const rows = [
            save,
            position, rotation,
            fov,
        ];
        const splats = !!this.ctx.splats?.();   // Gaussian splats: blurred in the raster view, no bokeh shape
        // depth of field: focus plane (distance along the view direction), aperture, shape of the opening
        const set = (label, key, mergeKey) => v => params.set({ [key]: v }, { undo: { label, mergeKey } });
        rows.push(...this._section('dof', t('properties.dof.label'), t(splats ? 'properties.dof.titleSplats' : 'properties.dof.title'), dof.enabled, v => {
            if (v && !params.get().focusSet) this.ctx.focusOnTarget({ record: false });
            set(t('properties.dof.undo.enabled'), 'enabled')(v);
            this._rebuild();
        }, () => {
            const sub = [];
            // focus: pause path tracing while dragging so the plane is visible in the preview
            // at least MIN_FOCUS_MM – a smaller value typed in shows the limit at once
            const setFocusDistance = set(t('properties.dof.undo.focusDistance'), 'focusDistance', 'dof-focus');
            let focusInputs = [];   // (this row's slider and field)
            const focus = this._rangeRow(t('properties.dof.focusDistance'), dof.focusDistance, MIN_FOCUS_MM, this.ctx.focusRange(), 'any', v => {
                const distance = Math.max(MIN_FOCUS_MM, v);
                if (distance !== v) { focusInputs[0].value = distance; focusInputs[1].value = fmt(distance); }
                setFocusDistance(distance);
            }, {
                onStart: () => this.ctx.onFocusEdit(true),
                onEnd: () => this.ctx.onFocusEdit(false),
            });
            focusInputs = [...focus.querySelectorAll('input')];
            [this.fields.focusRange, this.fields.focusNum] = focusInputs;
            if (dof.autoFocus) this.fields.focusRange.disabled = this.fields.focusNum.disabled = true;
            sub.push(focus);

            const pick = el('button', BUTTON, t('properties.dof.pick'));
            pick.title = t('properties.dof.pickTitle');
            pick.onclick = () => this.ctx.onPickFocus();
            const target = el('button', BUTTON, t('properties.dof.target'));
            target.title = t('properties.dof.targetTitle');
            target.onclick = () => { this.ctx.focusOnTarget(); this._rebuild(); };
            pick.disabled = target.disabled = dof.autoFocus;
            if (dof.autoFocus) pick.className = target.className = BUTTON + ' opacity-40';
            sub.push(this._row(t('properties.dof.focus'), pick, target));
            sub.push(this._checkRow(t('properties.dof.autoFocus'), t('properties.dof.autoFocusTitle'), dof.autoFocus, v => {
                set(t('properties.dof.undo.autoFocus'), 'autoFocus')(v);
                if (v) this.ctx.focusOnTarget({ record: false });
                this._rebuild();
            }));

            sub.push(this._rangeRow(t('properties.dof.fStop'), dof.fStop, 0.5, 22, 0.1, set(t('properties.dof.undo.fStop'), 'fStop', 'dof-fstop')));
            const blades = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
            for (const n of [0, 5, 6, 7, 8, 9]) blades.append(new Option(n ? t('properties.dof.bladesCount', { count: n }) : t('properties.dof.round'), n));
            blades.value = dof.blades;
            blades.title = t('properties.dof.bladesTitle');
            const setBlades = set(t('properties.dof.undo.blades'), 'blades');
            blades.onchange = () => setBlades(Number(blades.value));
            if (!splats) sub.push(this._row(t('properties.dof.bokeh'), blades));
            // display only (drawn over the picture every frame): no onDofChange – that restarted the path tracer
            sub.push(this._checkRow(t('properties.dof.plane'), t('properties.dof.planeTitle'), dof.showPlane, v => { params.set({ showPlane: v }); this._rebuild(); }));
            // legend of the blur tint (dof.js: green sharp → red very blurred)
            if (dof.showPlane && !splats) {
                const rgb = c => `rgb(${c.map(v => Math.round(v * 255)).join(' ')})`;
                const bar = el('div', 'h-2 min-w-0 flex-1 rounded-sm');
                bar.style.background = `linear-gradient(to right, ${rgb(DOF_RAMP.sharp)}, ${rgb(DOF_RAMP.mid)}, ${rgb(DOF_RAMP.blurred)})`;
                bar.title = t('properties.dof.legendTitle');
                sub.push(this._row('', el('span', 'shrink-0 text-white/50', t('properties.dof.legendSharp')), bar, el('span', 'shrink-0 text-white/50', t('properties.dof.legendBlurred'))));
            }
            sub.push(el('div', 'mt-1 text-white/40', t(splats ? 'properties.dof.hintSplats' : 'properties.dof.hint')));
            return sub;
        }));
        return rows;
    }

    // Image look: exposure + tone mapping (renderer), white balance/contrast/saturation (lens.look) – all view
    // modes, no path tracing restart; a section without checkbox (always applies)
    _lookSection() {
        const params = this.ctx.params.look, l = params.get();
        const set = (label, key, mergeKey) => v => params.set({ [key]: v }, { undo: { label, mergeKey } });
        return this._section('look', t('properties.look.title'), null, true, null, () => {
            const exposure = this._rangeRow(t('properties.look.exposure'), l.exposure, -4, 4, 0.05, set(t('properties.look.undo.exposure'), 'exposure', 'look-exposure'));
            exposure.title = t('properties.look.exposureTitle');
            const curve = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
            for (const k of l.toneMappings) curve.append(new Option(t(`properties.look.toneMappings.${k}`), k));
            curve.value = l.toneMapping;
            curve.title = t('properties.look.toneMappingTitle');
            const setCurve = v => { params.set({ toneMapping: v }, { undo: { label: t('properties.look.undo.toneMapping') } }); curve.value = v; };
            curve.onchange = () => setCurve(curve.value);
            const temperature = this._rangeRow(t('properties.look.temperature'), l.temperature, 2000, 12000, 50, set(t('properties.look.undo.temperature'), 'temperature', 'look-temperature'));
            temperature.title = t('properties.look.temperatureTitle');
            const tint = this._rangeRow(t('properties.look.tint'), l.tint, -1, 1, 0.01, set(t('properties.look.undo.tint'), 'tint', 'look-tint'));
            tint.title = t('properties.look.tintTitle');
            const reset = el('button', BUTTON + ' mt-0.5', t('properties.look.reset'));
            reset.onclick = () => {
                const neutral = { temperature: 6500, tint: 0, contrast: 1, saturation: 1, exposure: 0, toneMapping: 'neutral' };
                params.set(neutral, { undo: { label: t('properties.look.undo.reset'), always: true } });
                this._rebuild();
            };
            return [
                exposure,
                this._row(t('properties.look.toneMapping'), curve),
                temperature, tint,
                this._rangeRow(t('properties.look.contrast'), l.contrast, 0.5, 2, 0.01, set(t('properties.look.undo.contrast'), 'contrast', 'look-contrast')),
                this._rangeRow(t('properties.look.saturation'), l.saturation, 0, 2, 0.01, set(t('properties.look.undo.saturation'), 'saturation', 'look-saturation')),
                this._row('', reset),
            ];
        });
    }

    // Develop (develop.js): tone curve, clarity, vibrance, sharpening over the finished picture (display values) – like
    // the look, part of the camera's picture, live while dragging, no path tracing restart; a section without checkbox
    _developSection() {
        const params = this.ctx.params.look, l = params.get();
        const range = (key, min, max, step) => {
            const row = this._rangeRow(t(`properties.develop.${key}`), l[key], min, max, step,
                v => params.set({ [key]: v }, { undo: { label: t(`properties.develop.undo.${key}`), mergeKey: 'develop-' + key } }));
            if (has(`properties.develop.${key}Title`)) row.title = t(`properties.develop.${key}Title`);
            return row;
        };
        const heading = key => el('div', 'mb-0.5 mt-1 text-white/40', t(`properties.develop.${key}`));
        // the three split points of the curve regions (%), side by side; each between its neighbours
        const splits = ['curveSplit1', 'curveSplit2', 'curveSplit3'].map((key, i, keys) => {
            const input = el('input', INPUT);
            input.type = 'number';
            Object.assign(input, { min: 5, max: 95, step: 1, value: l[key] });
            input.title = t('properties.develop.splitTitle');
            const clampTo = v => {
                const lo = i > 0 ? Number(params.get()[keys[i - 1]]) + 5 : 5, hi = i < 2 ? Number(params.get()[keys[i + 1]]) - 5 : 95;
                return Math.round(Math.min(Math.max(v, lo), hi));
            };
            const set = v => { v = clampTo(v); input.value = v; params.set({ [key]: v }, { undo: { label: t('properties.develop.undo.split'), mergeKey: 'develop-' + key } }); };
            input.addEventListener('change', () => set(Number(input.value) || 0));
            draggable(input, { perPixel: () => 0.3, min: 5, max: 95, step: 1, onDrag: v => set(v) });
            return input;
        });
        // colour mode of black/white point + curve: hue-preserving or per channel in a wide working space
        const colorMode = el('select', SELECT);
        for (const k of ['hue', 'channels']) colorMode.append(new Option(t(`properties.develop.curveColors.${k}`), k));
        colorMode.value = l.curveColor === 'channels' ? 'channels' : 'hue';
        colorMode.title = t('properties.develop.curveColorTitle');
        colorMode.onchange = () => params.set({ curveColor: colorMode.value }, { undo: { label: t('properties.develop.undo.curveColor') } });
        const reset = el('button', BUTTON + ' mt-0.5', t('properties.develop.reset'));
        reset.onclick = () => {
            params.set({ ...NEUTRAL_DEVELOP }, { undo: { label: t('properties.develop.undo.reset'), always: true } });
            this._rebuild();
        };
        return this._section('develop', t('properties.develop.title'), null, true, null, () => [
            range('clarity', -100, 100, 1),
            range('vibrance', -100, 100, 1),
            heading('curve'),
            this._row(t('properties.develop.curveColor'), colorMode),
            range('whitePoint', 50, 150, 0.1),
            range('curveHighlights', -100, 100, 1),
            range('curveLights', -100, 100, 1),
            range('curveDarks', -100, 100, 1),
            range('curveShadows', -100, 100, 1),
            range('blackPoint', -20, 50, 0.1),
            this._row(t('properties.develop.splits'), ...splits),
            heading('sharpening'),
            range('sharpen', 0, 150, 1),
            range('sharpenRadius', 0.5, 3, 0.1),
            range('sharpenDetail', 0, 100, 1),
            this._row('', reset),
        ]);
    }

    // Bloom + chromatic aberration (post-processing, works in raster view and path tracing)
    _lensSection() {
        const params = this.ctx.params.lens;
        const lens = Object.fromEntries(['bloom', 'glare', 'flare', 'chromatic'].map(g => [g, params.get(g)]));
        const rows = [el('div', 'mt-2 border-t border-white/10 pt-2 text-white/60', t('properties.lens.title'))];
        const set = (group, label, key, mergeKey) => v => params.set(group, { [key]: v }, { undo: { label, mergeKey } });
        const effect = (group, build) => {
            rows.push(...this._section(group, t(`properties.lens.${group}`), t(`properties.lens.${group}Title`), lens[group].enabled, v => {
                set(group, t(`properties.lens.undo.${group}`), 'enabled')(v);
                this._rebuild();
            }, build));
        };
        effect('bloom', () => {
            const th = this._rangeRow(t('properties.lens.threshold'), lens.bloom.threshold, 0, 5, 0.01, set('bloom', t('properties.lens.undo.bloomThreshold'), 'threshold', 'bloom-threshold'));
            th.title = t('properties.lens.bloomThresholdTitle');
            return [
                this._rangeRow(t('properties.lens.strength'), lens.bloom.strength, 0, 3, 0.01, set('bloom', t('properties.lens.undo.bloomStrength'), 'strength', 'bloom-strength')),
                this._rangeRow(t('properties.lens.radius'), lens.bloom.radius, 0, 1, 0.01, set('bloom', t('properties.lens.undo.bloomRadius'), 'radius', 'bloom-radius')),
                th,
            ];
        });
        effect('glare', () => {
            const rays = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
            for (const n of [2, 4, 6, 8]) rays.append(new Option(t('properties.lens.raysCount', { count: n }), n));
            rays.value = lens.glare.rays;
            const setRays = set('glare', t('properties.lens.undo.glareRays'), 'rays');
            rays.onchange = () => setRays(Number(rays.value));
            const th = this._rangeRow(t('properties.lens.threshold'), lens.glare.threshold, 0, 10, 0.01, set('glare', t('properties.lens.undo.glareThreshold'), 'threshold', 'glare-threshold'));
            th.title = t('properties.lens.glareThresholdTitle');
            return [
                this._rangeRow(t('properties.lens.strength'), lens.glare.strength, 0, 5, 0.01, set('glare', t('properties.lens.undo.glareStrength'), 'strength', 'glare-strength')),
                this._rangeRow(t('properties.lens.length'), lens.glare.length, 0, 2, 0.01, set('glare', t('properties.lens.undo.glareLength'), 'length', 'glare-length')),
                this._rangeRow(t('properties.lens.glareSharpness'), lens.glare.sharpness, 0, 1, 0.01, set('glare', t('properties.lens.undo.glareSharpness'), 'sharpness', 'glare-sharpness')),
                this._rangeRow(t('properties.lens.glareChromatic'), lens.glare.chromatic, 0, 1, 0.01, set('glare', t('properties.lens.undo.glareChromatic'), 'chromatic', 'glare-chromatic')),
                this._row(t('properties.lens.rays'), rays),
                this._rangeRow(t('properties.lens.rotation'), lens.glare.rotation, 0, 180, 1, set('glare', t('properties.lens.undo.glareRotation'), 'rotation', 'glare-rotation')),
                th,
            ];
        });
        rows.push(...this._shaftsSection());
        // lens flare: ghosts + halo + glow from the same light as the shafts (brightest spot of the HDRI)
        effect('flare', () => {
            const f = (label, key, min, max, step, undo) => this._rangeRow(t(label), lens.flare[key], min, max, step, set('flare', t(undo), key, 'flare-' + key));
            return [
                f('properties.lens.strength', 'strength', 0, 3, 0.01, 'properties.lens.undo.flareStrength'),
                f('properties.lens.flareSpacing', 'spacing', 0.05, 0.8, 0.01, 'properties.lens.undo.flareSpacing'),
                f('properties.lens.flareHalo', 'halo', 0, 1, 0.01, 'properties.lens.undo.flareHalo'),
                f('properties.lens.flareChromatic', 'chromatic', 0, 1, 0.01, 'properties.lens.undo.flareChromatic'),
                f('properties.lens.flareSoftness', 'softness', 0, 1, 0.01, 'properties.lens.undo.flareSoftness'),
            ];
        });
        effect('chromatic', () => [
            this._rangeRow(t('properties.lens.strength'), lens.chromatic.strength, 0, 3, 0.01, set('chromatic', t('properties.lens.undo.chromaticStrength'), 'strength', 'chromatic-strength')),
        ]);
        return rows;
    }

    // Style filter (style-filters.js): one look over the finished picture – choice + the sliders of that look
    _styleSection() {
        const params = this.ctx.params.lens;
        const style = params.get('style');
        const mode = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
        for (const k of STYLE_MODES) mode.append(new Option(t(`properties.style.modes.${k}`), k));
        mode.value = style.mode;
        mode.title = t('properties.style.modeTitle');
        const setMode = v => { params.set('style', { mode: v }, { undo: { label: t('properties.style.undo.mode') } }); this._rebuild(); };
        mode.onchange = () => setMode(mode.value);
        // sliders per look: [key, label, min, max, step]
        const SLIDERS = {
            handheld: [['rows', 'rows', 48, 288, 1], ['dither', 'dither', 0, 1, 0.01]],
            pixel: [['size', 'size', 1, 32, 1], ['levels', 'levels', 2, 16, 1], ['dither', 'dither', 0, 1, 0.01]],
            lcd: [['size', 'size', 2, 24, 1], ['gap', 'gap', 0, 1, 0.01], ['glow', 'glow', 0, 1, 0.01]],
            crt: [['spacing', 'lineSpacing', 2, 12, 0.5], ['strength', 'strength', 0, 1, 0.01], ['curvature', 'curvature', 0, 1, 0.01], ['vignette', 'vignette', 0, 1, 0.01]],
            sketch: [['lines', 'lines', 0, 2, 0.01], ['hatching', 'hatching', 0, 1, 0.01], ['spacing', 'hatchSpacing', 3, 20, 0.5], ['color', 'color', 0, 1, 0.01]],
            ascii: [['size', 'size', 6, 40, 1], ['color', 'color', 0, 1, 0.01], ['brightness', 'brightness', 0.5, 2, 0.01]],
            rain: [['size', 'size', 8, 40, 1], ['speed', 'speed', 0, 3, 0.01], ['image', 'image', 0, 1, 0.01]],
            zebra: [['highlights', 'zebraHighlights', 0.7, 1, 0.01], ['shadows', 'zebraShadows', 0, 0.2, 0.005], ['size', 'zebraSize', 2, 24, 1]],
            codeSpace: [['mix', 'codeMix', 0, 1, 0.01], ['tint', 'codeTint', 0, 1, 0.01], ['size', 'codeSize', 0.25, 4, 0.01],
                ['speed', 'speed', 0, 3, 0.01], ['trail', 'codeTrail', 0.1, 3, 0.01], ['rate', 'codeRate', 0, 10, 0.1], ['base', 'codeBase', 0, 1, 0.01],
                ['random', 'codeRandom', 0, 1, 0.01], ['background', 'codeBackground', 0, 1, 0.01]],
        };
        return this._section('style', t('properties.style.title'), null, true, null, () => {
            const rows = [this._row(t('properties.style.mode'), mode)];
            const values = style.settings[style.mode];
            if (!values) return rows;
            // the values of this look (also when undone after the look changed)
            const look = style.mode;
            const write = (key, v, undo) => params.set('style', { settings: { [look]: { [key]: v } } }, { undo });
            const set = (label, key) => v => write(key, v, { label: t('properties.style.undo.param', { name: label }), mergeKey: `style-${look}-${key}` });
            if (style.mode === 'codeSpace') {
                rows.push(el('div', 'mb-1 text-white/40', t('properties.style.codeHint')));
                const name = t('properties.style.codeColor');
                rows.push(this._row(name, colorField(values.color, { onInput: set(name, 'color') })));
            }
            for (const [key, label, min, max, step] of SLIDERS[style.mode]) {
                const name = t(`properties.style.${label}`);
                rows.push(this._rangeRow(name, values[key], min, max, step, set(name, key)));
            }
            if (style.mode === 'handheld') {
                const palette = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
                for (const k of ['green', 'grey']) palette.append(new Option(t(`properties.style.palettes.${k}`), k));
                palette.value = values.palette;
                const setPalette = v => { write('palette', v, { label: t('properties.style.undo.param', { name: t('properties.style.palette') }) }); palette.value = v; };
                palette.onchange = () => setPalette(palette.value);
                rows.push(this._row(t('properties.style.palette'), palette));
            }
            return rows;
        });
    }

    // instance family of a part/assembly (duplicate.js): "instance of X · n in all" + make unique; a copy made unique says so
    _instanceRow(entry, info) {
        const box = el('div', 'mt-1.5 border-t border-white/10 pt-1.5');
        const text = el('div', 'mb-1 text-white/60', info.unique
            ? t('properties.instance.unique', { name: info.name })
            : t('properties.instance.info', { name: info.name, count: info.linked }));
        box.append(text);
        if (!info.unique) {
            const b = el('button', BUTTON, t('properties.instance.makeUnique'));
            b.title = t('properties.instance.makeUniqueTitle');
            b.onclick = () => this.ctx.instances.makeUnique(entry.key);
            box.append(b);
        }
        return box;
    }

    // UV mapping of a model/assembly/part (uv-mapping.js): own or inherited from above; changing a value while it is
    // inherited gives the node its own mapping (starting from the inherited values)
    _mappingSection(entry) {
        const api = this.ctx.uvMapping;
        const { own, inherited, from, below } = api.get(entry.key);
        const shown = own || inherited || DEFAULT_MAPPING;
        // undo/redo on the mappings of this node and the nodes below (a change replaces those below – undo brings them
        // back; recorded by the engine). The panel is rebuilt unless a slider of it is being dragged (type changes rebuild it)
        const set = mapping => {
            const before = api.get(entry.key).own;
            api.set(entry.key, mapping, { undo: { label: t('properties.mapping.undo'), mergeKey: `mapping-${entry.key}` } });
            const after = api.get(entry.key).own;
            if (!live || !before !== !after || before?.type !== after?.type) this._rebuild();
        };
        let live = false;
        const change = patch => {
            live = true;
            try { set({ ...(api.get(entry.key).own || shown), ...patch }); } finally { live = false; }
        };
        const select = (options, value, label, onChange) => {
            const box = el('select', INPUT.replace('text-right', 'text-left') + ' cursor-pointer');
            for (const [v, text] of options) box.append(new Option(text, v));
            box.value = value;
            box.onchange = () => onChange(box.value);
            return box;
        };
        const typeName = type => t(`properties.mapping.types.${type}`);
        // inherited: first entry = no own mapping; otherwise "standard" without scale is the same as none
        const types = MAPPING_TYPES.map(k => [k, typeName(k)]);
        if (inherited) types.unshift(['', t('properties.mapping.inherited', { type: typeName(inherited.type), name: from })]);
        const plain = v => !inherited && isPlain({ ...api.get(entry.key).own, type: v });
        const type = select(types, own ? own.type : inherited ? '' : 'standard', t('properties.mapping.type'),
            v => set(!v || plain(v) ? null : { ...shown, type: v }));
        type.title = t('properties.mapping.typeTitle');
        return this._section('mapping', t('properties.mapping.title'), null, true, null, () => {
            const rows = [this._row(t('properties.mapping.type'), type)];
            if (shown.type !== 'standard') {
                const axis = select(MAPPING_AXES.map(k => [k, t(`properties.mapping.axes.${k}`)]), shown.axis, '', v => change({ axis: v }));
                rows.push(this._row(t('properties.mapping.axis'), axis));
                rows.push(this._rangeRow(t('properties.mapping.rotation'), shown.rotation, -180, 180, 1, v => change({ rotation: v }), this._dragHooks()));
            }
            // standard: the file's UVs at their real size (uv-mapping.js uvDensity)
            if (shown.type === 'standard') rows.push(this._checkRow(t('properties.mapping.real'), t('properties.mapping.realTitle'), !!shown.real, v => change({ real: v || undefined })));
            const scale = this._rangeRow(t('properties.mapping.scale'), shown.scale, 0.1, 10, 0.01, v => change({ scale: v }), this._dragHooks());
            scale.title = t('properties.mapping.scaleTitle');
            rows.push(scale);
            // shift in tiles of the material (slider: one tile either way – a repeating texture is periodic; the field
            // takes any value)
            for (const key of ['offsetU', 'offsetV']) {
                const row = this._rangeRow(t(`properties.mapping.${key}`), shown[key] || 0, -1, 1, 0.01, v => change({ [key]: v }), this._dragHooks());
                row.title = t('properties.mapping.offsetTitle');
                rows.push(row);
            }
            if (!own && inherited) rows.push(el('div', 'mb-1 text-white/40', t('properties.mapping.inheritHint')));
            if (below) rows.push(el('div', 'mb-1 text-white/40', t('properties.mapping.belowHint', { count: below })));
            return rows;
        });
    }

    // Effect section with a separator line. Header: arrow + name (left) fold the settings in/out like the
    // scene graph, checkbox + description switch the effect; switching it on also unfolds it.
    // Unfolded state per browser (localStorage)
    _section(id, label, title, enabled, onChange, build) {
        const box = el('div', 'mt-1.5 border-t border-white/10 pt-1.5');
        const name = el('button', '-ml-1 flex min-w-0 cursor-pointer items-center gap-0.5 text-left text-white/60 hover:text-white');
        name.innerHTML = icon('caret-right', 'size-3 shrink-0 transition-transform');
        name.append(el('span', 'min-w-0', label));
        if (title == null) box.append(this._row(name));   // no checkbox: always applies
        else {
            const check = el('input', 'size-3.5 shrink-0 cursor-pointer accent-sky-400');
            check.type = 'checkbox';
            check.id = `prop-check-${++checkId}`;
            check.checked = enabled;
            check.title = title;
            check.onchange = () => {
                if (check.checked) { expanded.add(id); saveExpanded(); }
                onChange(check.checked);
            };
            const text = el('label', 'min-w-0 cursor-pointer truncate text-white/50', title);
            text.htmlFor = check.id;
            box.append(this._row(name, check, text));
        }
        const body = el('div', enabled ? '' : 'opacity-50');
        body.append(...build());
        const sync = () => {
            body.hidden = !expanded.has(id);
            name.firstElementChild.style.transform = body.hidden ? '' : 'rotate(90deg)';
            name.title = t(body.hidden ? 'properties.section.expand' : 'properties.section.collapse');
        };
        name.onclick = () => {
            if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
            saveExpanded();
            sync();
        };
        sync();
        box.append(body);
        return [box];
    }

    /** Update the focus field (autofocus, focus by click) without rebuilding the panel */
    /** Camera position/rotation into the fields (while orbiting; not the focused field) */
    refreshCamera() {
        if (!this.fields.cp0) return;
        const camera = this.ctx.params.camera.get();
        const set = (name, v) => {
            const field = this.fields[name];
            if (field && focusedIn(field) !== field) field.value = fmt(v);
        };
        camera.position.forEach((v, i) => set('cp' + i, v));
        // tilt/pan from the orientation, roll from its own value (this runs inside the orbit update, before the
        // roll is applied again)
        camera.rotation.forEach((v, i) => set('cr' + i, v));
        // view angle: the side views of the view cube change it (in their flight, and back when turning away)
        const angle = camera.fov;
        if (this.fields.fovRange && focusedIn(this.fields.fovRange) !== this.fields.fovRange) this.fields.fovRange.value = angle;
        set('fovNum', angle);
    }

    refreshFocus() {
        const { focusRange, focusNum } = this.fields;
        if (!focusRange) return;
        const dof = this.ctx.params.dof.get();
        focusRange.max = Math.max(Number(focusRange.max), dof.focusDistance);
        if (focusedIn(focusRange) !== focusRange) focusRange.value = dof.focusDistance;
        if (focusedIn(focusNum) !== focusNum) focusNum.value = fmt(dof.focusDistance);
    }

    // --- Building blocks ---

    _row(label, ...controls) {
        const row = el('div', 'mb-1 grid grid-cols-[4.5rem_1fr] items-center gap-1.5');
        const box = el('div', 'flex min-w-0 items-center gap-1');
        box.append(...controls);
        row.append(typeof label === 'string' ? el('span', 'text-white/60', label) : label, box);
        return row;
    }

    // name and description are <label>s of the checkbox – clicking the text toggles it too
    _checkRow(label, title, checked, onChange) {
        const box = el('input', 'size-3.5 shrink-0 cursor-pointer accent-sky-400');
        box.type = 'checkbox';
        box.id = `prop-check-${++checkId}`;
        box.checked = checked;
        box.title = title;
        box.onchange = () => onChange(box.checked);
        const name = el('label', 'cursor-pointer text-white/60', label);
        const text = el('label', 'min-w-0 cursor-pointer truncate text-white/50', title);
        name.htmlFor = text.htmlFor = box.id;
        return this._row(name, box, text);
    }

    // X/Y/Z fields; dragging a field sideways changes it live (onChange(values, true)), see draggable()
    _vectorRow(label, key, onChange) {
        const angle = key === 'r' || key === 'cr', scale = key === 's';
        // per pixel: 0.5°, 1 % of the scale, positions 1/500 of the scene size (at least 0.1 mm)
        const perPixel = angle ? () => 0.5 : scale ? v => Math.max(Math.abs(v), 0.1) * 0.01 : () => Math.max((this.ctx.sceneSize?.() || 1000) / 500, 0.1);
        const values = () => inputs.map(x => Number(x.value) || 0);
        const inputs = ['X', 'Y', 'Z'].map((axis, i) => {
            const input = el('input', INPUT);
            input.type = 'number';
            input.step = angle ? '1' : scale ? '0.1' : 'any';
            input.title = axis;
            this.fields[key + i] = input;
            input.addEventListener('change', () => onChange(values(), false));
            draggable(input, {
                perPixel, min: scale ? 1e-3 : -Infinity,
                onDrag: () => onChange(values(), true),
                onStart: () => this.ctx.onFieldDrag?.(key, true),
                onEnd: () => { onChange(values(), true); this.ctx.onFieldDrag?.(key, false); },
            });
            return input;
        });
        return this._row(label, ...inputs);
    }

    // dragging a slider = reduced path tracing (like orbiting the camera), release = full quality
    _dragHooks() {
        return { onStart: () => this.ctx.onSliderDrag?.(true), onEnd: () => this.ctx.onSliderDrag?.(false) };
    }

    // hooks: { onStart, onEnd } – slider is dragged / released
    _rangeRow(label, value, min, max, step, onChange, hooks = {}) {
        const range = el('input', 'min-w-0 flex-1 accent-sky-400');
        range.type = 'range';
        Object.assign(range, { min, max, step, value });
        const num = el('input', INPUT.replace('w-full', 'w-14') + ' flex-none');
        num.type = 'number';
        Object.assign(num, { min, max, step, value: fmt(value) });
        range.oninput = () => { num.value = fmt(Number(range.value)); onChange(Number(range.value)); };
        num.onchange = () => { range.value = num.value; onChange(Number(num.value)); };
        // drag the number sideways like the slider (300 px = whole range), snapped to its step
        const span = Number(max) - Number(min);
        draggable(num, {
            perPixel: () => (Number.isFinite(span) && span > 0 ? span / 300 : 1),
            min: Number(min), max: Number(max), step: Number(step) || 0,
            onDrag: v => { range.value = v; onChange(v); },
            onStart: () => hooks.onStart?.(),
            onEnd: () => hooks.onEnd?.(),
        });
        if (hooks.onStart) {
            range.addEventListener('pointerdown', () => {
                hooks.onStart();
                window.addEventListener('pointerup', () => hooks.onEnd?.(), { once: true });
            });
        }
        return this._row(label, range, num);
    }
}

// i18n keys, translated at render time
const KIND_LABEL = Object.fromEntries(['selection', 'model', 'node', 'surface', 'light', 'environment', 'camera', 'folder', 'slicer', 'view', 'views'].map(k => [k, `properties.kind.${k}`]));

// IFC class: readable label + the class itself ("Wand · IFCWALLSTANDARDCASE")
const classText = type => (has(`bim.classes.${type.toUpperCase()}`) ? `${t(`bim.classes.${type.toUpperCase()}`)} · ${type}` : type);

// width × height × depth (x, y – up –, z) in mm, from 10 m on in metres; four significant digits
function formatSize(size) {
    if (!size) return '–';
    const metres = Math.max(size.x, size.y, size.z) >= 10000;
    const k = metres ? 1000 : 1;
    const nf = new Intl.NumberFormat(getLocale(), { maximumSignificantDigits: 4 });
    return t('properties.transform.sizeValue', { w: nf.format(size.x / k), h: nf.format(size.y / k), d: nf.format(size.z / k),
        unit: t(metres ? 'properties.transform.unitM' : 'properties.transform.unitMm') });
}

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
}
