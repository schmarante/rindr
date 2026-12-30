// Material registry: all materials of the scene with their own ID.
//  - Dummy materials from the STEP colors (source 'step')
//  - Materials from glTF/.fbx (source 'import', with textures in def.render – not in the JSON)
//  - Instances from the library (source 'library', libraryId) and custom ones (source 'custom'); materials of an own
//    library (material-libraries.js) keep where they came from in def.library – their pictures go into scene files
//  - Assignment to objects (groups/meshes), JSON export/import
// Every material is a RindrMaterial (toon.js: MeshPhysicalNodeMaterial + optional toon lighting, TSL); the path
// tracer reads the same physical parameters. Style params: toon (raster light steps), flat (plain base colour), contour (lines, contour.js).
import * as THREE from 'three/webgpu';
import { uniform, screenCoordinate, fract, dot, vec2, materialThickness, modelWorldMatrix } from 'three/tsl';
import { MATERIAL_PRESETS, presetName } from './material-presets.js';
import { createImportGraph, IMPORT_SLOTS, shadingGraph, migrateGraph } from './material-graph.js';
import { t } from './i18n.js';
import { RindrMaterial } from './materials/toon.js';
import { normalizeType, paramsForType, typeAllowsGraph } from './material-types.js';
import { parsePresetId, originOf, libraryMaps, embeddedMaps, pictureData, getLibrary } from './material-libraries.js';

// Parameter description (also for the editor panel). Labels: materials.params.<key>,
// group labels: materials.paramGroups.<group> (group = id, also used for the collapse state); step: slider step
// (default: a hundredth of the range); toggle: a checkbox (0 / 1). The physical ones follow OpenPBR (notes/material-format.md: names, mapping,
// what the raster view leaves out) – defaults of the newer ones as before them, so saved materials look the same.
export const PARAMS = [
    { key: 'color', type: 'color', default: '#808080', group: 'base' },
    { key: 'metalness', type: 'number', min: 0, max: 1, default: 0, group: 'base' },
    { key: 'roughness', type: 'number', min: 0, max: 1, default: 0.5, group: 'base' },
    // OpenPBR base_diffuse_roughness: rough diffuse (clay, cloth) – energy-preserving Oren-Nayar, path tracer only
    { key: 'diffuseRoughness', type: 'number', min: 0, max: 1, default: 0, group: 'base' },
    { key: 'specularIntensity', type: 'number', min: 0, max: 1, default: 1, group: 'base' },
    // Fresnel at the shading normal: a dielectric's gloss by Fresnel at the angle between view and shading normal,
    // the diffuse × (1 − F) – the model of renderers that weigh reflection and diffuse that way (MAX import); off =
    // OpenPBR's per-microfacet Fresnel (notes/materials.md "Fresnel at the surface normal")
    { key: 'fresnelNormal', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'base' },
    // OpenPBR specular_color: tint of the dielectric reflection; on metals the edge tint (F82, path tracer)
    { key: 'specularColor', type: 'color', default: '#ffffff', group: 'base' },
    // OpenPBR specular_roughness_anisotropy (brushed metal) and the direction (degrees, three.js: radians)
    { key: 'anisotropy', type: 'number', min: 0, max: 1, default: 0, group: 'base' },
    { key: 'anisotropyRotation', type: 'number', min: -180, max: 180, step: 1, default: 0, group: 'base' },
    { key: 'clearcoat', type: 'number', min: 0, max: 1, default: 0, group: 'clearcoat' },
    { key: 'clearcoatRoughness', type: 'number', min: 0, max: 1, default: 0, group: 'clearcoat' },
    // OpenPBR coat_color (what the coat lets through – tints everything below it) and coat_ior
    { key: 'clearcoatColor', type: 'color', default: '#ffffff', group: 'clearcoat' },
    { key: 'clearcoatIor', type: 'number', min: 1, max: 3, default: 1.5, group: 'clearcoat' },
    // OpenPBR coat_darkening (0 = no darkening, as before; 1 = the physical darkening of the base by light the coat
    // reflects back down), coat_roughness_anisotropy and its direction (geometry_coat_tangent, degrees) – path tracer
    { key: 'clearcoatDarkening', type: 'number', min: 0, max: 1, default: 0, group: 'clearcoat' },
    { key: 'clearcoatAnisotropy', type: 'number', min: 0, max: 1, default: 0, group: 'clearcoat' },
    { key: 'clearcoatAnisotropyRotation', type: 'number', min: -180, max: 180, step: 1, default: 0, group: 'clearcoat' },
    { key: 'transmission', type: 'number', min: 0, max: 1, default: 0, group: 'glass' },
    // up to 3.5: gems (diamond 2.42, moissanite 2.65, rutile 2.9) and scenes that exaggerate them for more sparkle; the
    // path tracer refracts any value – only its energy compensation table for rough glass ends at 2.5
    { key: 'ior', type: 'number', min: 1, max: 3.5, step: 0.01, default: 1.5, group: 'glass' },
    // OpenPBR transmission_dispersion_scale / _abbe_number: rainbow fringes in glass (three.js dispersion = 20 × scale
    // / Abbe number, KHR_materials_dispersion; the path tracer traces one wavelength per path)
    { key: 'dispersion', type: 'number', min: 0, max: 1, default: 0, group: 'glass' },
    // Abbe number: real glasses ~20 (dense flint) to ~90; below ~17 an artistic exaggeration (user, Nov. 2026: rainbow
    // fringes like in a reference render – about 5 × dense flint; OpenPBR takes any positive value)
    { key: 'dispersionAbbe', type: 'number', min: 2, max: 91, step: 1, default: 20, group: 'glass' },
    { key: 'thickness', type: 'number', min: 0, max: 50, default: 0, group: 'glass' },
    // OpenPBR geometry_thin_walled: a sheet without inside (leaf, paper, lamp shade) – no refraction, no absorption
    { key: 'thinWalled', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'glass' },
    { key: 'attenuationColor', type: 'color', default: '#ffffff', group: 'glass' },
    { key: 'attenuationDistance', type: 'number', min: 0.1, max: 100, default: 100, group: 'glass' },
    // OpenPBR transmission_scatter (+ _anisotropy): scattering inside the glass over the same distance – milk glass,
    // juice, jade (path tracer: random walk, medium.js; raster: an approximation)
    { key: 'transmissionScatter', type: 'color', default: '#000000', group: 'glass' },
    { key: 'transmissionScatterAnisotropy', type: 'number', min: -0.9, max: 0.9, default: 0, group: 'glass' },
    { key: 'sheen', type: 'number', min: 0, max: 1, default: 0, group: 'sheen' },
    { key: 'sheenColor', type: 'color', default: '#ffffff', group: 'sheen' },
    { key: 'sheenRoughness', type: 'number', min: 0, max: 1, default: 1, group: 'sheen' },
    { key: 'iridescence', type: 'number', min: 0, max: 1, default: 0, group: 'effects' },
    // OpenPBR thin_film_thickness (here nm, OpenPBR µm) / thin_film_ior – defaults as three.js had them (400 nm, 1.3)
    { key: 'iridescenceThickness', type: 'number', min: 50, max: 1200, step: 10, default: 400, group: 'effects' },
    { key: 'iridescenceIOR', type: 'number', min: 1, max: 2.5, default: 1.3, group: 'effects' },
    { key: 'emissive', type: 'color', default: '#000000', group: 'effects' },
    { key: 'emissiveIntensity', type: 'number', min: 0, max: 20, default: 1, group: 'effects' },
    { key: 'opacity', type: 'number', min: 0, max: 1, default: 1, group: 'effects' },
    // subsurface scattering (toon.js: approximation in the raster view and by default in the path tracer; accurate
    // mode = random walk after OpenPBR in the path tracer, 2–5× the render time); radius = mean free path of red light
    // in scene units (mm for CAD models), anisotropy = OpenPBR subsurface_scatter_anisotropy (accurate mode)
    { key: 'subsurface', type: 'number', min: 0, max: 1, default: 0, group: 'subsurface' },
    { key: 'subsurfaceColor', type: 'color', default: '#ffffff', group: 'subsurface' },
    { key: 'subsurfaceRadius', type: 'number', min: 0.05, max: 50, default: 2, group: 'subsurface' },
    { key: 'subsurfaceMode', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'subsurface' },
    { key: 'subsurfaceAnisotropy', type: 'number', min: -0.9, max: 0.9, default: 0, group: 'subsurface' },
    // glowing marble veins inside the object (marble.js, raster + path tracer); scale = scene units per pattern unit
    { key: 'marble', type: 'number', min: 0, max: 5, default: 0, group: 'marble' },
    { key: 'marbleColor', type: 'color', default: '#33ff73', group: 'marble' },
    { key: 'marbleScale', type: 'number', min: 0.5, max: 200, default: 10, group: 'marble' },
    // style: toon shading / flat colour (raster; matte in the path tracer) and contour lines (contour.js, all view modes)
    { key: 'toon', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'style' },
    { key: 'flat', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'style' },
    { key: 'contour', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'style' },
    { key: 'contourColor', type: 'color', default: '#000000', group: 'style' },
    { key: 'contourWidth', type: 'number', min: 0.5, max: 6, default: 1.5, group: 'style' },
    // cloud (clouds.js): density 0 = off; puff = how far the cloud swells over the shape (share of its size)
    { key: 'cloud', type: 'number', min: 0, max: 5, default: 0, group: 'cloud' },
    { key: 'cloudColor', type: 'color', default: '#ffffff', group: 'cloud' },
    { key: 'cloudPuff', type: 'number', min: 0.02, max: 0.25, default: 0.05, group: 'cloud' },
    // wool (wool.js): fibres on the surface (raster), length as a share of the scene size
    { key: 'wool', type: 'number', min: 0, max: 1, default: 0, group: 'wool' },
    { key: 'woolLength', type: 'number', min: 0.005, max: 0.08, default: 0.03, group: 'wool' },
    // grass (grass.js): real blades on the surface; height as a share of the scene size, density 1 = lawn, dry =
    // share of straw-coloured blades
    { key: 'grass', type: 'number', min: 0, max: 1, default: 0, group: 'grass' },
    { key: 'grassHeight', type: 'number', min: 0.005, max: 0.15, default: 0.03, group: 'grass' },
    { key: 'grassDensity', type: 'number', min: 0.1, max: 2, default: 1, group: 'grass' },
    { key: 'grassDry', type: 'number', min: 0, max: 1, default: 0, group: 'grass' },
    // hair and bristles (hair.js): real fibres – fill the shape (brush knot, a cylinder of hair: the mesh is only the outline)
    // or grow from the surface (fur); thickness and length in mm, density = how much of the area the fibres cover
    { key: 'hair', type: 'number', min: 0, max: 1, default: 0, group: 'hair' },
    { key: 'hairGrow', type: 'number', min: 0, max: 1, step: 1, toggle: true, default: 0, group: 'hair' },
    // fill: the direction the fibres run (roots → tips) – the scene's axes as seen (Y up), or the shape's longest extent
    { key: 'hairAxis', type: 'select', options: ['up', 'down', 'x', '-x', 'z', '-z', 'long'], default: 'up', group: 'hair' },
    { key: 'hairTipColor', type: 'color', default: '#e8e0d0', group: 'hair' },
    { key: 'hairThickness', type: 'number', min: 0.01, max: 2, step: 0.005, default: 0.12, group: 'hair' },
    { key: 'hairDensity', type: 'number', min: 0.02, max: 1, default: 0.35, group: 'hair' },
    { key: 'hairLength', type: 'number', min: 0.5, max: 300, step: 0.5, default: 15, group: 'hair' },
    { key: 'hairSpread', type: 'number', min: 0, max: 1, default: 0.3, group: 'hair' },
    { key: 'hairTaper', type: 'number', min: 0, max: 1, default: 0.6, group: 'hair' },
    { key: 'hairCurl', type: 'number', min: 0, max: 1, default: 0.05, group: 'hair' },
    { key: 'hairClump', type: 'number', min: 0, max: 1, default: 0.15, group: 'hair' },
    { key: 'hairVariation', type: 'number', min: 0, max: 1, default: 0.2, group: 'hair' },
    { key: 'hairDroop', type: 'number', min: 0, max: 1, default: 0.15, group: 'hair' },
    // soap film (soap.js): thin-film colours, film = mean thickness in nm, swirl = how much it varies, swirl size ×
    // share of the scene size; the glass params stay (soap bubble preset: transmission 1, ior 1)
    { key: 'soap', type: 'number', min: 0, max: 1, default: 0, group: 'soap' },
    { key: 'soapFilm', type: 'number', min: 100, max: 1000, default: 380, group: 'soap' },
    { key: 'soapSwirl', type: 'number', min: 0, max: 1, default: 0.7, group: 'soap' },
    { key: 'soapScale', type: 'number', min: 0.2, max: 4, default: 1, group: 'soap' },
    // rounded edges (edges.js): shading only – the normal turns towards the neighbouring face within the radius
    // (scene units, mm for CAD; 0 = off), raster + path tracer; strength scales the tilt (a bump amount, 0 = off);
    // concave = inner edges too
    { key: 'edgeRadius', type: 'number', min: 0, max: 20, default: 0, group: 'edges' },
    { key: 'edgeStrength', type: 'number', min: 0, max: 1, default: 1, group: 'edges' },
    { key: 'edgeConcave', type: 'number', min: 0, max: 1, default: 1, group: 'edges' },
    { key: 'edgeWear', type: 'number', min: 0, max: 1, default: 0, group: 'edges' },   // outer edges polished within the radius
];
const PARAM_BY_KEY = Object.fromEntries(PARAMS.map(p => [p.key, p]));

// Fade-in of new parts during import: object.userData.fade (0..1) per object, pixels discarded via
// a noise pattern (interleaved gradient noise) – no transparency, no material copies, shadows fade
// along. Without fade (= 1) every pixel stays. The path tracer ignores the mask.
const FADE = uniform(1).onObjectUpdate(({ object }) => object.userData.fade ?? 1);
// Glass thickness (transmission, absorption) is meant in world mm like the other values, the path tracer measures real
// distances. three's raster refraction takes it in the model's local units and multiplies by the model's scale: an
// imported model scaled to mm (cm × 10, m × 1000) made the light path through tinted glass that much longer – tinted
// glass and the watery slime turned black in Default while HQ was right. The scale is divided back out.
const modelScale = modelWorldMatrix.element(0).xyz.length().add(modelWorldMatrix.element(1).xyz.length()).add(modelWorldMatrix.element(2).xyz.length()).div(3);
export const WORLD_THICKNESS = materialThickness.div(modelScale.max(1e-6));

export const FADE_MASK = FADE.greaterThan(fract(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715))).mul(52.9829189)));

let idCounter = 0;
const newId = () => `mat-${Date.now().toString(36)}-${(idCounter++).toString(36)}`;

export class MaterialManager extends EventTarget {
    /** Events: 'change' (list/assignment), 'update' (parameters of a material, detail: { id }) */
    constructor() {
        super();
        this.entries = new Map();   // id -> { def, material }
        this.history = null;        // History (history.js) – changes are recorded there
    }

    get list() {
        return [...this.entries.values()];
    }

    get(id) {
        return this.entries.get(id) || null;
    }

    /** Create a material; def: { id?, name, source, libraryId?, params } */
    create(def, { silent = false } = {}) {
        const full = {
            id: def.id && !this.entries.has(def.id) ? def.id : newId(),
            name: def.name || t('materials.defaultNames.material'),
            source: def.source || 'custom',
            libraryId: def.libraryId || null,
            params: normalizeType({ ...def.params }),   // one material type (material-types.js)
            graph: def.graph ? structuredClone(def.graph) : null,
            render: def.render || null,   // { maps, side, alphaTest, transparent, normalScale, ... } (import)
            origin: def.origin || null,   // origin for step/import (STEP color or material index in the file)
            modified: !!def.modified,
            // own library it came from: { id, name, revision, material, maps?: { slot: picture key } } (material-libraries.js)
            library: def.library || null,
        };
        // Import: the file's textures as nodes, so the node editor shows everything
        if (!full.graph && full.source === 'import' && hasGraphMaps(full.render)) full.graph = createImportGraph(full.render.maps, full.render.missing, importGraphOptions(full.render));
        const material = new RindrMaterial();
        material.maskNode = FADE_MASK;
        material.thicknessNode = WORLD_THICKNESS;
        material.name = full.name;
        material.userData.materialId = full.id;
        const entry = { def: full, material };
        this.entries.set(full.id, entry);
        this._apply(entry);
        if (!silent) {
            this._emit('change');
            const saved = { ...full, graph: full.graph && structuredClone(full.graph) };
            this.history?.record({
                label: t('materials.undo.create'),
                undo: () => this._delete(full.id),
                redo: () => this.create(saved),
            });
        }
        return entry;
    }

    /**
     * Material creation for one import: identical materials whose names differ only in a copy suffix (".10", ".001",
     * " (2)" – exporters number every copy of a material) become one, named without the suffix. Identical = same
     * parameters, graph, render settings and textures (the same picture with the same mapping). Different names stay
     * apart even when identical (they may mean different things – the panel's "merge duplicates" asks).
     * @returns {(def: object) => string} create(def) → material id (silent, like create(def, { silent: true }))
     */
    importMaterials() {
        const bySignature = new Map();
        const pictures = new Map();   // picture (three Source / image) → number within this import
        const textureKey = tex => {
            if (!tex?.isTexture) return tex ?? null;
            const picture = tex.source ?? tex.image ?? tex;
            if (!pictures.has(picture)) pictures.set(picture, pictures.size);
            return [pictures.get(picture), tex.channel, tex.flipY, tex.colorSpace, tex.wrapS, tex.wrapT, tex.offset?.toArray(), tex.repeat?.toArray(), tex.rotation, tex.center?.toArray()];
        };
        return def => {
            const base = baseMaterialName(def.name);
            const { maps, ...renderRest } = def.render || {};
            const textures = {};
            for (const [key, tex] of Object.entries(maps || {})) textures[key] = textureKey(tex);
            const signature = stableJson({ name: base, params: def.params, graph: def.graph || null, render: renderRest, textures });
            const known = bySignature.get(signature);
            if (known) {
                const entry = this.get(known);
                if (entry && entry.def.name !== base) { entry.def.name = base; entry.material.name = base; }
                return known;
            }
            const id = this.create(def, { silent: true }).def.id;
            bySignature.set(signature, id);
            return id;
        };
    }

    /** Dummy material for a STEP color (rgb 0..1) – only once per color */
    forStepColor(rgb) {
        const hex = rgb ? '#' + new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace).getHexString() : '#7a7a7a';
        const origin = rgb ? hex : 'default';
        for (const e of this.entries.values()) {
            if (e.def.source === 'step' && e.def.origin === origin) return e;
        }
        return this.create({
            name: rgb ? t('materials.defaultNames.stepColor', { color: hex.toUpperCase() }) : t('materials.defaultNames.stepDefault'),
            source: 'step',
            origin,
            params: { color: hex, metalness: 0.8, roughness: 0.2 },
        }, { silent: true });
    }

    /**
     * Bring a library preset into the scene (reuse an existing unmodified instance). fallback: { params, graph } of the
     * preset when its category is not loaded here yet (a drag from another tab – material-transfer.js); id: the new one's
     * (a remote UI names it – it opens it at once)
     */
    fromLibrary(libraryId, fallback = null, { id } = {}) {
        // an own library's material: the scene's copy only while it is the library's current revision
        const own = parsePresetId(libraryId);
        const current = own ? getLibrary(own.lib)?.revision ?? null : null;
        for (const e of this.entries.values()) {
            if (e.def.libraryId === libraryId && !e.def.modified && (!own || e.def.library?.revision === current)) return e;
        }
        const preset = MATERIAL_PRESETS.find(p => p.libraryId === libraryId) || (fallback?.params ? fallback : null);
        if (!preset) return null;
        if (!own || !preset.custom) return this.create({ id, name: presetName(libraryId), source: 'library', libraryId, params: preset.params, graph: preset.graph });
        // pictures follow (loaded from the package once): missing until then, linked into the slots of its graph
        const { maps, render } = preset.custom;
        const slots = Object.keys(maps || {});
        const entry = this.create({ id, name: preset.name, source: 'library', libraryId, params: preset.params, graph: preset.graph,
            render: slots.length ? { ...(render || {}), maps: {}, missing: Object.fromEntries(slots.map(k => [k, { url: maps[k].file.split('/').pop() }])) } : null,
            library: originOf(libraryId) });
        if (slots.length) libraryMaps(libraryId).then(tex => this.linkImportMaps(entry.def.id, tex, { keepGraph: true }));
        return entry;
    }

    duplicate(id) {
        const src = this.get(id);
        if (!src) return null;
        return this.create({ ...src.def, id: undefined, name: t('materials.defaultNames.copy', { name: src.def.name }), source: 'custom', libraryId: null });
    }

    remove(id) {
        if (this.usage(id) > 0) return false;
        const e = this.get(id);
        if (!e) return false;
        const saved = { ...e.def, graph: e.def.graph && structuredClone(e.def.graph) };
        this._delete(id);
        this.history?.record({
            label: t('materials.undo.delete'),
            undo: () => this.create(saved),
            redo: () => this._delete(id),
        });
        return true;
    }

    /** Change parameters */
    setParams(id, params) {
        const e = this.get(id);
        if (!e) return;
        const before = snapshot(e);
        Object.assign(e.def.params, params);
        e.def.modified = true;
        this._apply(e);
        this._emit('update', { id });
        this._recordEdit(id, t('materials.undo.edit'), before, `params:${id}:${Object.keys(params).join()}`);
    }

    /** Switch the material type (material-types.js) – one undo step; types without node editor drop the graph */
    setType(id, type) {
        const e = this.get(id);
        if (!e || e.def.params.type === type) return;
        const before = snapshot(e);
        e.def.params = paramsForType(e.def.params, type, defaults());
        if (!typeAllowsGraph(type)) e.def.graph = null;
        e.def.modified = true;
        this._apply(e);
        this._emit('update', { id });
        this._recordEdit(id, t('materials.undo.type'), before);
    }

    /**
     * Set the node graph (null = no graph)
     * @param {string} [mergeKey]  merge continuous changes of the same value into one undo step
     */
    setGraph(id, graph, mergeKey) {
        const e = this.get(id);
        if (!e) return;
        const before = snapshot(e);
        const layoutOnly = sameShading(e.def.graph, graph);   // nodes moved: no rebuild, no path tracer restart
        e.def.graph = graph;
        if (!layoutOnly) {
            e.def.modified = true;
            this._apply(e);
            this._emit('update', { id });
        }
        this._recordEdit(id, t('materials.undo.editGraph'), before, mergeKey && `graph:${id}:${mergeKey}`);
    }

    /**
     * Settings of the graph's output node (tile size, resolution, relief, displacement) – edited in the material panel.
     * One undo step per setting while it is dragged; `outside`: the open node editor takes the graph over.
     */
    /**
     * Relief height (mm) of an imported material's bump map, measured on its meshes once they are known
     * (mesh-importer.js fitImportRelief) – kept in render for a rebuilt import graph; uvLength: the meshes' surface length
     * per UV unit (mm) – the relief's texel size while the meshes are not in the scene yet (graph-apply.js). No undo
     * step, not marked as edited (like the import itself).
     */
    setImportRelief(id, height, uvLength = null) {
        const entry = this.get(id);
        if (!entry?.def.render || !Number.isFinite(height)) return;
        entry.def.render.reliefHeight = height;
        if (uvLength > 0) entry.def.render.uvLength = uvLength;
        const out = entry.def.graph?.nodes?.find(n => n.type === 'output');
        if (!out || entry.def.modified) return;
        out.params = { ...out.params, reliefHeight: height };
        this._apply(entry);
    }

    setOutputParams(id, params) {
        const e = this.get(id);
        const out = e?.def.graph?.nodes?.find(n => n.type === 'output');
        if (!out) return;
        const before = snapshot(e);
        const graph = structuredClone(e.def.graph);
        const o = graph.nodes.find(n => n.type === 'output');
        o.params = { ...o.params, ...params };
        e.def.graph = graph;
        e.def.modified = true;
        this._apply(e);
        this._emit('update', { id, outside: true });
        this._recordEdit(id, t('materials.undo.editGraph'), before, `output:${id}:${Object.keys(params).join()}`);
    }

    /**
     * Textures of an import material that were missing at import and arrived later (relinked in place): maps into
     * render.maps, the slots out of render.missing, base colour back to the shader's tint (it was toned down while
     * the image was missing) unless edited. An unedited material gets its import graph again (the image as a node);
     * an edited graph is kept – the image is there as "Import-Textur" to connect. No undo step (like the import).
     */
    linkImportMaps(id, maps, { color = null, keepGraph = false } = {}) {
        const entry = this.get(id);
        if (!entry?.def.render) return;
        const { def } = entry;
        const auto = !def.modified && !keepGraph;   // keepGraph: a library material's own graph names its slots
        def.render = { ...def.render, maps: { ...def.render.maps, ...maps }, missing: { ...def.render.missing } };
        for (const key of Object.keys(maps)) delete def.render.missing[key];
        if (color && auto) def.params = { ...def.params, color };
        if (auto) def.graph = hasGraphMaps(def.render) ? createImportGraph(def.render.maps, def.render.missing, importGraphOptions(def.render)) : null;
        this._apply(entry);
        this._emit('update', { id, linked: true });
    }

    rename(id, name) {
        const e = this.get(id);
        if (!e) return;
        const before = snapshot(e);
        e.def.name = name;
        e.material.name = name;
        this._emit('change');
        this._recordEdit(id, t('materials.undo.rename'), before);
    }

    /** Assign the material to all meshes below object */
    assign(object, id) {
        const e = this.get(id);
        if (!e || !object) return 0;
        let n = 0;
        object.traverse(c => {
            if (c.isMesh && !c.isSplat && c.material !== e.material) {   // Gaussian splats: no material slot
                c.material = e.material;
                n++;
            }
        });
        this._emit('change');
        return n;
    }

    /** IDs of the materials below an object (ordered by frequency) */
    materialsOf(object) {
        const count = new Map();
        object?.traverse(c => {
            const id = c.isMesh && c.material?.userData?.materialId;   // material arrays (animation puppet): skipped
            if (id) count.set(id, (count.get(id) || 0) + 1);
        });
        return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    }

    /** Usage of all materials (number of meshes) in one pass over the scene */
    usageCounts() {
        const counts = new Map();
        this.scene?.traverse(c => {
            const id = c.isMesh && c.material?.userData?.materialId;   // material arrays (animation puppet): skipped
            if (id) counts.set(id, (counts.get(id) || 0) + 1);
        });
        return counts;
    }

    usage(id) {
        return this.usageCounts().get(id) || 0;
    }

    /** Remove unused import materials (e.g. after re-tessellation or a new model) */
    pruneUnused(sources = ['step', 'import']) {
        const counts = this.usageCounts();
        const textures = new Set();
        for (const [id, e] of this.entries) {
            if (sources.includes(e.def.source) && !counts.get(id)) {
                e.material.dispose();
                Object.values(e.def.render?.maps || {}).forEach(t => textures.add(t));
                this.entries.delete(id);
            }
        }
        // Only dispose textures that no remaining material (e.g. a copy) uses
        for (const e of this.entries.values()) Object.values(e.def.render?.maps || {}).forEach(t => textures.delete(t));
        textures.forEach(t => t.dispose());
        this._emit('change');
    }

    /** Are there materials with the same name? (cheap check for the "merge identical" button) */
    hasNameTwins() {
        const names = new Set();
        for (const e of this.entries.values()) {
            if (names.has(e.def.name)) return true;
            names.add(e.def.name);
        }
        return false;
    }

    /**
     * Groups of identical materials: same name, parameters, node graph, render settings and texture content
     * (e.g. the same file loaded twice – every import creates its own materials and textures).
     * @returns {Promise<string[][]>} per group [keeper ID, …duplicate IDs]; keeper = most used
     */
    async findDuplicates() {
        const counts = this.usageCounts();
        const groups = new Map();
        for (const e of this.entries.values()) {
            const { name, params, graph, render } = e.def;
            const maps = {};
            for (const [key, tex] of Object.entries(render?.maps || {}).sort()) maps[key] = await textureFingerprint(tex);
            const { maps: _, ...renderRest } = render || {};
            const sig = stableJson({ name, params, graph: graph || null, render: renderRest, maps });
            if (!groups.has(sig)) groups.set(sig, []);
            groups.get(sig).push(e.def.id);
        }
        return [...groups.values()].filter(g => g.length > 1)
            .map(g => g.sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0)));
    }

    // --- JSON ---

    /**
     * textures: the pictures of own-library materials as data URLs (`textures`, by key – scene files and the material
     * export open complete without the library); `libraries` names the libraries used
     */
    toJSON(ids = [...this.entries.keys()], { textures = true } = {}) {
        const defs = ids.map(id => this.get(id)).filter(Boolean).map(({ def }) => def);
        const out = {
            format: 'step-viewer-materials',
            version: 1,
            materials: defs.map(def => ({
                id: def.id, name: def.name, source: def.source, libraryId: def.libraryId,
                params: def.params, graph: def.graph || undefined, origin: def.origin || undefined,
                modified: def.modified || undefined,
                library: def.library || undefined,
                // texture settings of its pictures (repeat, offset … – the pictures themselves are under `textures`)
                mapSettings: def.library?.maps ? mapSettings(def.render?.maps) : undefined,
            })),
        };
        const used = defs.filter(d => d.library);
        if (used.length) {
            out.libraries = [...new Map(used.map(d => [d.library.id, { id: d.library.id, name: d.library.name, revision: d.library.revision }])).values()];
            if (textures) {
                const pics = {};
                for (const d of used) for (const key of Object.values(d.library.maps || {})) if (pictureData(key)) pics[key] = pictureData(key);
                if (Object.keys(pics).length) out.textures = pics;
            }
        }
        return out;
    }

    /** Take over materials from JSON; same ID -> gets updated. Returns the entries. */
    fromJSON(json) {
        if (!json || !Array.isArray(json.materials)) throw new Error(t('materials.errors.notMaterialFile'));
        const out = [];
        const changed = [];   // [id, before] (undo)
        const created = [];
        for (const m of json.materials) {
            const existing = m.id && this.get(m.id);
            if (existing) {
                changed.push([existing.def.id, snapshot(existing)]);
                existing.def.name = m.name || existing.def.name;
                existing.def.params = normalizeType({ ...m.params });
                existing.def.graph = m.graph ? structuredClone(m.graph) : null;
                existing.material.name = existing.def.name;
                this._apply(existing);
                out.push(existing);
            } else {
                const entry = this.create({ ...m, source: m.source === 'step' ? 'custom' : (m.source || 'custom'), render: libraryRender(m) }, { silent: true });
                created.push({ ...entry.def });
                out.push(entry);
                this._linkLibraryPictures(entry, m, json.textures);
            }
        }
        this._emit('change');
        const after = changed.map(([id]) => [id, snapshot(this.get(id))]);
        this.history?.record({
            label: t('materials.undo.import'),
            undo: () => {
                created.forEach(d => this._delete(d.id));
                changed.forEach(([id, s]) => this._restoreSnapshot(id, s));
            },
            redo: () => {
                after.forEach(([id, s]) => this._restoreSnapshot(id, s));
                created.forEach(d => { if (!this.get(d.id)) this.create(d, { silent: true }); });
                this._emit('change');
            },
        });
        return out;
    }

    /**
     * Take over the materials of a scene state. STEP/import materials are matched to the current model
     * via their origin (their IDs are created anew on every import), all others via the ID.
     * @returns {Map<string, string>} stored ID -> current ID
     */
    restore(json) {
        const idMap = new Map();
        const taken = new Set();   // import materials already matched (the same file loaded twice)
        // older scenes: import origins without file name ("import:3") – match any file's material no. 3
        const legacy = o => /^import:\d+$/.test(o || '');
        const sameOrigin = (e, m) => e.def.origin === m.origin || (legacy(m.origin) && e.def.origin?.endsWith(':' + m.origin.slice(7)));
        for (const m of json?.materials || []) {
            let target = null;
            if (m.source === 'step' || m.source === 'import') {
                target = this.list.find(e => e.def.source === m.source && !taken.has(e) && sameOrigin(e, m)) || null;
                if (!target) continue;   // does not belong to the loaded model
                if (m.source === 'import') taken.add(target);
            } else {
                target = this.get(m.id);
                if (target && target.def.source !== m.source) target = null;
            }
            if (target) {
                target.def.name = m.name || target.def.name;
                // an import material: parameters newer than the file keep the import's value (MAX edge strength)
                target.def.params = m.source === 'import' ? { ...target.def.params, ...m.params } : { ...m.params };
                target.def.graph = m.graph ? structuredClone(m.graph)
                    : target.def.source === 'import' && hasGraphMaps(target.def.render) ? createImportGraph(target.def.render.maps, target.def.render.missing, importGraphOptions(target.def.render)) : null;
                target.def.modified = !!m.modified;
                target.material.name = target.def.name;
                this._apply(target);
            } else {
                target = this.create({ ...m, render: libraryRender(m) }, { silent: true });
            }
            if (m.library && target.def.source !== 'import' && target.def.source !== 'step') {
                target.def.library = m.library;
                if (!target.def.render && m.library.maps) target.def.render = libraryRender(m);
                this._linkLibraryPictures(target, m, json.textures);
            }
            idMap.set(m.id, target.def.id);
        }
        this._emit('change');
        return idMap;
    }

    // --- internal ---

    // the pictures of an own-library material from a scene file / material JSON: the library's own when it is loaded
    // in the same revision, else the data URLs the file carries
    _linkLibraryPictures(entry, m, textures) {
        const slots = m.library?.maps;
        if (!slots || !Object.keys(slots).length) return;
        const presetId = `lib:${m.library.id}/${m.library.material}`;
        const same = getLibrary(m.library.id)?.revision === m.library.revision;
        const job = same ? libraryMaps(presetId) : embeddedMaps(slots, textures, m.mapSettings);
        job.then(maps => { if (this.get(entry.def.id) && Object.keys(maps).length) this.linkImportMaps(entry.def.id, maps, { keepGraph: true }); })
            .catch(err => console.warn('[Materials] library pictures:', err?.message || err));
    }

    // Remove a material for good (also undo of "create"); if it is still in use, it stays
    _delete(id) {
        const e = this.get(id);
        if (!e || this.usage(id) > 0) return;
        e.material.dispose();
        this.entries.delete(id);
        this._emit('change');
    }

    _recordEdit(id, label, before, mergeKey) {
        if (!this.history) return;
        const after = snapshot(this.get(id));
        if (JSON.stringify(before) === JSON.stringify(after)) return;   // e.g. node clicked, not moved
        this.history.record({
            label, mergeKey,
            undo: () => this._restoreSnapshot(id, before),
            redo: () => this._restoreSnapshot(id, after),
        });
    }

    _restoreSnapshot(id, s) {
        const e = this.get(id);
        if (!e) return;
        const renamed = e.def.name !== s.name;
        e.def.name = s.name;
        e.material.name = s.name;
        const layoutOnly = JSON.stringify(e.def.params) === JSON.stringify(s.params) && sameShading(e.def.graph, s.graph);
        e.def.params = { ...s.params };
        e.def.graph = s.graph ? structuredClone(s.graph) : null;
        e.def.modified = s.modified;
        if (!layoutOnly) this._apply(e);
        this._emit(layoutOnly ? 'layout' : 'update', { id, restored: true });
        if (renamed) this._emit('change');
    }

    _apply(entry) {
        const { material, def } = entry;
        migrateGraph(def.graph);   // older graph format (scenes, material files, the old library): up to date, same look
        applyParams(material, def.params);
        if (def.render) applyRender(material, def.render, !!def.graph?.nodes?.length);
        material.needsUpdate = true;
        // Hook for the node editor (graph -> TSL/textures)
        this.onApply?.(entry);
    }

    _emit(type, detail) {
        this.dispatchEvent(new CustomEvent(type, { detail }));
    }
}

/** Standalone material from parameters (not registered – e.g. a library preset's thumbnail) */
export function buildMaterial(params) {
    const material = new RindrMaterial();
    applyParams(material, params);
    return material;
}

function applyParams(material, params) {
    const p = { ...defaults(), ...params };
    material.color.set(p.color);
    material.metalness = p.metalness;
    material.roughness = p.roughness;
    material.diffuseRoughness = p.diffuseRoughness;   // EON diffuse: path tracer, raster (three.js r187); × diffuseRoughnessMap (node graph)
    material.specularIntensity = p.specularIntensity;
    material.specularColor.set(p.specularColor);
    material.anisotropy = p.anisotropy;
    // a rotation without anisotropy would read as an edge radius in the path tracer (edges.js stand-in)
    material.anisotropyRotation = p.anisotropy > 0 ? THREE.MathUtils.degToRad(p.anisotropyRotation) : 0;
    material.clearcoat = p.clearcoat;
    material.clearcoatRoughness = p.clearcoatRoughness;
    material.setCoat(p.clearcoatColor, p.clearcoatIor, p.clearcoatDarkening, p.clearcoatAnisotropy, p.clearcoatAnisotropyRotation);
    material.transmission = p.transmission;
    material.ior = p.ior;
    material.dispersion = p.dispersion > 0 ? 20 * p.dispersion / Math.max(p.dispersionAbbe, 1) : 0;
    // thin walled: three.js and the path tracer take thickness 0 (and no absorption distance) as a thin wall
    material.thickness = p.thinWalled > 0 ? 0 : p.thickness;
    material.attenuationColor.set(p.attenuationColor);
    material.attenuationDistance = p.thinWalled > 0 ? Infinity : p.attenuationDistance;
    material.sheen = p.sheen;
    material.sheenColor.set(p.sheenColor);
    material.sheenRoughness = p.sheenRoughness;
    material.iridescence = p.iridescence;
    material.emissive.set(p.emissive);
    material.emissiveIntensity = p.emissiveIntensity;
    material.opacity = p.opacity;
    material.transparent = p.opacity < 1;
    material.setOpenPbr();   // raster terms of diffuse roughness / metal edge tint (openpbr-lighting.js)
    material.fresnelNormal = p.fresnelNormal > 0 ? 1 : 0;   // Fresnel at the shading normal (raster + path tracer)
    material.setSubsurface(p.subsurface, p.subsurfaceColor, p.subsurfaceRadius, p.subsurfaceMode, p.subsurfaceAnisotropy);   // after the physical params
    material.setTransmissionScatter(p.transmissionScatter, p.transmissionScatterAnisotropy);   // after setSubsurface
    material.setMarble(p.marble, p.marbleColor, p.marbleScale);
    material.setCloud(p.cloud, p.cloudColor, p.cloudPuff);
    material.setWool(p.wool, p.woolLength);
    material.setGrass(p.grass, p.grassHeight, p.grassDensity, p.grassDry);
    material.setHair(p.hair, { mode: p.hairGrow > 0 ? 'grow' : 'fill', axis: p.hairAxis, thickness: p.hairThickness, taper: p.hairTaper, density: p.hairDensity, length: p.hairLength,
        spread: p.hairSpread, curl: p.hairCurl, clump: p.hairClump, variation: p.hairVariation, droop: p.hairDroop, tipColor: p.hairTipColor });
    material.setSoap(p.soap, p.soapFilm, p.soapSwirl, p.soapScale);   // after setMarble (shares stand-in fields)
    if (!material.soap) {
        // thin film (the soap film sets its own)
        material.iridescenceIOR = p.iridescenceIOR;
        material.iridescenceThicknessMinimum = material.iridescenceThicknessMaximum = p.iridescenceThickness;
    }
    material.setEdges(p.edgeRadius, p.edgeConcave, p.edgeStrength, p.edgeWear);
    material.toon = p.toon > 0;
    material.flat = p.flat > 0;
    if (material.flat) {
        // flat: no diffuse response, the colour as emission – the path tracer shows it as it is too (no light
        // steps in HQ), the raster output takes the emission (toon.js)
        material.color.set(0x000000);
        material.emissive.set(p.color);
        material.emissiveIntensity = 1;
    }
    material.userData.contour = p.contour > 0 ? { color: p.contourColor, width: p.contourWidth } : null;
}

// Textures and display properties of imported materials. With a node graph, graph-apply sets the
// maps of the graph inputs (IMPORT_SLOTS) itself – here only the remaining ones (alpha, bump, …).
// Without a graph all of them; when removing baked maps, graph-apply restores the import map from
// userData.importMaps.
function applyRender(material, r, hasGraph) {
    const baked = material.userData.graphMaps || {};
    const bakedSlots = new Set(Object.keys(baked).map(k => GRAPH_MAP_SLOTS[k]));
    for (const [key, tex] of Object.entries(r.maps || {})) {
        if (hasGraph ? !IMPORT_SLOTS[key] : !bakedSlots.has(key)) material[key] = tex;
    }
    material.userData.importMaps = r.maps || {};
    material.side = material.soap ? THREE.DoubleSide : (r.side ?? THREE.FrontSide);   // soap: both skins
    material.alphaTest = r.alphaTest || 0;
    if (r.transparent) material.transparent = true;
    if (r.normalScale && !baked.height) material.normalScale.fromArray(r.normalScale);
    material.bumpScale = r.bumpScale ?? 1;
    material.aoMapIntensity = r.aoMapIntensity ?? 1;
    // colours per vertex of the imported geometry (× the colour; a mesh without them stays as it is – three.js and the
    // path tracer take white where the attribute is missing)
    material.vertexColors = !!r.vertexColors;
}
// Graph slot -> map property (like SLOTS in graph-apply.js)
const GRAPH_MAP_SLOTS = {
    color: 'map', metalness: 'metalnessMap', roughness: 'roughnessMap', diffuseRoughness: 'diffuseRoughnessMap', clearcoat: 'clearcoatMap',
    clearcoatRoughness: 'clearcoatRoughnessMap', transmission: 'transmissionMap', sheen: 'sheenColorMap',
    emissive: 'emissiveMap', normal: 'normalMap', ao: 'aoMap', height: 'normalMap',
    coatNormal: 'clearcoatNormalMap', coatHeight: 'clearcoatNormalMap', anisotropyMap: 'anisotropyMap', coatAnisotropyMap: 'coatAnisotropyMap',
    specularIntensity: 'specularIntensityMap', specularColor: 'specularColorMap', sheenRoughness: 'sheenRoughnessMap',
    iridescence: 'iridescenceMap', coatColor: 'coatColorMap', coatIor: 'coatIorMap', coatDarkening: 'coatDarkeningMap',
    transmissionColor: 'attenuationColorMap', transmissionDepth: 'attenuationDistanceMap',
};

// texture settings of a material's pictures (saved next to the embedded pictures)
function mapSettings(maps) {
    const out = {};
    for (const [slot, tex] of Object.entries(maps || {})) {
        if (!tex?.isTexture) continue;
        out[slot] = { colorSpace: tex.colorSpace, flipY: tex.flipY, wrapS: tex.wrapS, wrapT: tex.wrapT, channel: tex.channel, rotation: tex.rotation,
            repeat: tex.repeat.toArray(), offset: tex.offset.toArray(), center: tex.center.toArray() };
    }
    return out;
}
// render data of an own-library material from JSON before its pictures arrive: the slots as missing
const libraryRender = m => (m.library?.maps && Object.keys(m.library.maps).length
    ? { maps: {}, missing: Object.fromEntries(Object.entries(m.library.maps).map(([k, key]) => [k, { url: key.split('/').pop() }])) } : undefined);

// import graph options from the material's render data: the relief height measured for its bump map
const importGraphOptions = render => ({ reliefHeight: render?.reliefHeight ?? null });
const hasGraphMaps = render => [...Object.keys(render?.maps || {}), ...Object.keys(render?.missing || {})].some(k => IMPORT_SLOTS[k]);

// editable part of a material (undo)
// same material result: graphs differ at most in where the nodes sit in the editor
function sameShading(a, b) {
    return JSON.stringify(shadingGraph(a)) === JSON.stringify(shadingGraph(b));
}

function snapshot(entry) {
    const { def } = entry;
    return { name: def.name, params: { ...def.params }, graph: def.graph ? structuredClone(def.graph) : null, modified: def.modified };
}

function defaults() {
    return Object.fromEntries(PARAMS.map(p => [p.key, p.default]));
}

export { PARAM_BY_KEY };

// JSON with sorted keys (parameter order must not matter)
// name without an exporter's copy suffix: "Wood.001", "Wood.10", "Wood (2)" → "Wood" (a name of digits only stays)
export function baseMaterialName(name) {
    const base = String(name ?? '').replace(/(?:\.\d+| \(\d+\))$/, '');
    return base.trim() ? base : String(name ?? '');
}

function stableJson(v) {
    if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
    return JSON.stringify(v ?? null);
}

// Content of a texture for comparisons: size, sampling settings and a 16×16 thumbnail of the picture (two
// imports of the same file are different objects with the same picture). Cached per texture.
const fingerprints = new WeakMap();
async function textureFingerprint(tex) {
    if (!tex) return null;
    if (fingerprints.has(tex)) return fingerprints.get(tex);
    const img = tex.image;
    const settings = [tex.wrapS, tex.wrapT, ...tex.repeat.toArray(), ...tex.offset.toArray(), tex.rotation, tex.flipY, tex.channel, tex.colorSpace];
    let pixels = '';
    try {
        if (img?.data) {
            // data texture: every n-th value
            const step = Math.max(1, Math.floor(img.data.length / 256));
            for (let i = 0; i < img.data.length; i += step) pixels += img.data[i] + ',';
        } else if (img?.width && img?.height) {
            const canvas = new OffscreenCanvas(16, 16);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0, 16, 16);
            pixels = Array.from(ctx.getImageData(0, 0, 16, 16).data).join(',');
        } else if (tex.mipmaps?.[0]?.data) {
            // compressed (KTX2): bytes of the first level
            const d = tex.mipmaps[0].data, step = Math.max(1, Math.floor(d.length / 256));
            for (let i = 0; i < d.length; i += step) pixels += d[i] + ',';
        }
    } catch {
        pixels = tex.uuid;   // unreadable: never equal to another texture
    }
    const fp = `${img?.width || 0}x${img?.height || 0}|${settings.join(',')}|${pixels}`;
    fingerprints.set(tex, fp);
    return fp;
}
