// Applies the node graph of a material (hook MaterialManager.onApply):
//  - constant inputs -> material parameters (immediately)
//  - texture inputs -> baked maps (asynchronously, then onBaked -> update the path tracer)
//  - import texture directly at the matching input -> original texture as map (parameter = factor)
// If an imported material has a graph, the graph alone decides about the maps of these slots:
// unconnected inputs have no map (applyRender does not set them then).
// Baked maps repeat UV_TILE / size times per UV unit (output node `size` = mm per baked tile); a preview entry
// (entry.preview, material thumbnails on a sphere with 0..1 UVs) shows one tile across the visible half instead.
// UV mode (a picture that does not repeat – decal, isUvMode): the maps are baked once over the UV range of the meshes
// using the material (uvDomain callback) and placed there (repeat/offset, clamped) – no repetition.
// Relief: a height in mm (output reliefHeight); the normal map's slope = height difference over the texel's true size –
// tile mode: tile (mm) / resolution; UV mode: UV range × the meshes' surface length per UV unit (uvMetric callback) /
// resolution; a height picture from the file (bump map, placed with its own repeat): that length / repeat / resolution.
import * as THREE from 'three/webgpu';
import { evaluateGraph, evaluateNode, nodeSignature, GraphBaker, loadImageTexture, isUvMode, bakeResolution, BAKE_SIZE, hasImage } from './material-graph.js';
import { PARAMS } from './material-manager.js';
import { UV_TILE } from './box-project.js';
import { tracedGraph, GRAPH_TRACING } from './pt-graphs.js';

const defaultParams = () => Object.fromEntries(PARAMS.map(p => [p.key, p.default]));
// wait after a change before baking (changes in quick succession – a dragged value – bake once); baking is cheap
// now that values do not compile anew (material-graph.js uniformConstants) – was 150 ms
const BAKE_DELAY = 40;

// input -> material property (value) / map / value when a map is set / sRGB map
const SLOTS = {
    color: { prop: 'color', map: 'map', unit: '#ffffff', srgb: true },
    metalness: { prop: 'metalness', map: 'metalnessMap', unit: 1 },
    roughness: { prop: 'roughness', map: 'roughnessMap', unit: 1 },
    diffuseRoughness: { prop: 'diffuseRoughness', map: 'diffuseRoughnessMap', unit: 1 },
    specularIntensity: { prop: 'specularIntensity', map: 'specularIntensityMap', unit: 1, alpha: true },
    specularColor: { prop: 'specularColor', map: 'specularColorMap', unit: '#ffffff', srgb: true },
    clearcoat: { prop: 'clearcoat', map: 'clearcoatMap', unit: 1 },
    clearcoatRoughness: { prop: 'clearcoatRoughness', map: 'clearcoatRoughnessMap', unit: 1 },
    transmission: { prop: 'transmission', map: 'transmissionMap', unit: 1 },
    sheen: { prop: 'sheen', map: 'sheenColorMap', unit: 1 },
    sheenRoughness: { prop: 'sheenRoughness', map: 'sheenRoughnessMap', unit: 1, alpha: true },
    iridescence: { prop: 'iridescence', map: 'iridescenceMap', unit: 1 },
    // thin film thickness: three and the path tracer mix minimum → maximum by the map (green) – minimum 0 below
    iridescenceThickness: { map: 'iridescenceThicknessMap' },
    emissive: { prop: 'emissive', map: 'emissiveMap', unit: '#ffffff', srgb: true },
    ao: { map: 'aoMap' },
    normal: { map: 'normalMap' },
    height: { map: 'normalMap' },   // after 'normal': relief takes precedence
    alpha: { map: 'alphaMap' },     // cutout: alpha test at 0.5
    coatNormal: { map: 'clearcoatNormalMap' },
    coatHeight: { map: 'clearcoatNormalMap' },   // after 'coatNormal': relief takes precedence
    // strength + direction combined in material-graph.js (evaluateGraph: RG direction, B strength)
    anisotropyMap: { map: 'anisotropyMap' },
    coatAnisotropyMap: { map: 'coatAnisotropyMap' },
    // OpenPBR coat colour / IOR / darkening (RindrMaterial, values set below – setCoat), transmission colour (= the
    // attenuation colour) and depth (factor on the attenuation distance)
    coatColor: { map: 'coatColorMap', srgb: true },
    coatIor: { map: 'coatIorMap' },
    coatDarkening: { map: 'coatDarkeningMap' },
    transmissionColor: { prop: 'attenuationColor', map: 'attenuationColorMap', unit: '#ffffff', srgb: true },
    transmissionDepth: { map: 'attenuationDistanceMap' },
    // grass masks (grass.js reads them at each blade's root – no map of three's; factors on the material's values)
    grassHeight: { map: 'grassHeightMap' },
    grassDensity: { map: 'grassDensityMap' },
    grassDry: { map: 'grassDryMap' },
};
// relief inputs: baked from a height into a normal map
const RELIEF = new Set(['height', 'coatHeight']);

export class GraphApplier {
    /**
     * @param {{ onBaked?: (entry) => void, uvDomain?: (material) => { min: number[], max: number[] } | null,
     *   uvMetric?: (material) => number | null }} opts
     *   uvDomain: UV range of the meshes using a material (UV mode); null → 0..1
     *   uvMetric: surface length (mm) of one UV unit on the meshes using a material (relief of a picture from the file)
     */
    constructor(renderer, { onBaked, uvDomain, uvMetric } = {}) {
        this.baker = new GraphBaker(renderer);
        this.onBaked = onBaked || (() => {});
        this.uvDomain = uvDomain || (() => null);
        this.uvMetric = uvMetric || (() => null);
        this.images = new Map();     // Data-URL -> Promise<Texture>
        this.queue = Promise.resolve();
        this.pending = new Map();    // material ID -> timer
        this.waiting = new Set();    // material IDs with a bake run waiting in the queue
        this.baking = new Set();     // material IDs being baked right now
        this.previewing = 0;         // node previews being baked right now (HQ pauses meanwhile, like for the bakes)
        this.tracing = GRAPH_TRACING;  // the path tracer traces graph inputs itself (pt-graphs.js) – switch for tests
    }

    /** Synchronous part; schedules the baking */
    apply(entry) {
        const { material, def } = entry;
        const graph = def.graph;
        const maps = material.userData.graphMaps ||= {};
        if (!graph?.nodes?.length) {
            material.userData.ptGraph = null;
            this._clearMaps(material, Object.keys(maps));
            material.alphaTest = def.render?.alphaTest || 0;
            return;
        }
        // images not loaded yet count as constant grey for now -> load, then evaluate again
        if (graph.nodes.some(n => hasImage(n) && !this.images.get(n.params.image)?.loaded)) {
            this._imageTextures(graph)
                .then(() => { if (entry.def.graph === graph) this.apply(entry); })
                .catch(err => console.error('[Material graph] Image could not be loaded:', err));
        }
        let result;
        try {
            result = this._evaluate(entry);
        } catch (err) {
            console.warn('[Material graph]', err.message);
            return;
        }
        const textured = [];
        const params = { ...defaultParams(), ...def.params };
        const assigned = new Set();   // map properties occupied by an input (normalMap: normal/height)
        for (const [key, slot] of Object.entries(SLOTS)) {
            const r = result[key];
            if (!r || r.kind !== 'tsl') this._clearMaps(material, [key], null);
            if (!r) {
                if (!assigned.has(slot.map)) setMap(material, slot.map, null);
                continue;
            }
            assigned.add(slot.map);
            if (r.kind === 'const') {
                setMap(material, slot.map, null);
                if (slot.prop) setProp(material, slot.prop, r.value);
            } else if (r.kind === 'map') {
                material[slot.map] = r.texture;
                if (slot.prop) setProp(material, slot.prop, params[slot.prop]);   // parameter as factor
            } else {
                if (slot.prop) setProp(material, slot.prop, slot.unit);
                if (maps[key]) material[slot.map] = maps[key];   // until (re)baked: previous texture
                textured.push(key);
            }
        }
        // thin film thickness from the graph: a factor on the material's thickness (maximum) – a map from 0, a constant
        // as both ends (material-manager.js set minimum = maximum = the thickness; the soap film keeps its own)
        const film = result.iridescenceThickness;
        if (film && !material.soap) {
            if (film.kind === 'const') material.iridescenceThicknessMinimum = material.iridescenceThicknessMaximum *= Math.max(0, film.value);
            else material.iridescenceThicknessMinimum = 0;
        }
        // grass masks as constants: factors on the blades' height, density and dry share (RindrMaterial.setGrass just
        // set them from the params)
        const grass = material.userData.grass;
        if (grass) for (const [input, field] of [['grassHeight', 'height'], ['grassDensity', 'density'], ['grassDry', 'dry']]) {
            if (result[input]?.kind === 'const') grass[field] *= Math.max(0, result[input].value);
        }
        // what the graph gives its inputs – shown locked in the material panel and the output node (material-groups.js
        // graphValue): constants here, the mean of a baked map after the bake (graphMeans, _bake)
        const values = material.userData.graphValues = {};
        for (const [key, r] of Object.entries(result)) if (r?.kind === 'const') values[key] = r.value;
        for (const [name, key] of [['anisotropyConst', 'anisotropy'], ['coatAnisotropyConst', 'coatAnisotropy']]) {
            const c = result[name];
            if (c?.strength !== null && c?.strength !== undefined) values[key] = c.strength;
            if (c?.direction !== null && c?.direction !== undefined) values[key + 'Direction'] = c.direction;
        }
        if (result.height?.kind === 'tsl') material.normalScale.setScalar(1);
        if (result.coatHeight?.kind === 'tsl') material.clearcoatNormalScale.setScalar(1);
        // anisotropy from the graph: a linked map multiplies the material's values (unit where the graph drives them);
        // constants straight into the material (direction 0..1 = 0..180°)
        const aMap = result.anisotropyMap, aConst = result.anisotropyConst;
        if (aMap) {
            if (aMap.strength) material.anisotropy = 1;
            if (aMap.direction) material.anisotropyRotation = 0;
        } else if (aConst) {
            if (aConst.strength !== null) material.anisotropy = aConst.strength;
            if (aConst.direction !== null) material.anisotropyRotation = aConst.direction * Math.PI;
        }
        // the coat's the same way (RindrMaterial: OpenPBR's own coat anisotropy, raster + path tracer)
        const cMap = result.coatAnisotropyMap, cConst = result.coatAnisotropyConst;
        if (material.setCoatAnisotropy && (cMap || cConst)) {
            const strength = cMap ? (cMap.strength ? 1 : null) : cConst.strength;
            const direction = cMap ? (cMap.direction ? 0 : null) : cConst.direction;
            material.setCoatAnisotropy(strength ?? material.coatAnisotropy, direction !== null ? direction * Math.PI : material.coatAnisotropyRotation);
        }
        // coat colour / IOR / darkening (RindrMaterial.setCoat): a constant straight into the material; a baked map
        // multiplies a unit value (colour white, darkening 1) or carries the value itself (IOR: 0..1 = 1.0..3.0);
        // not linked: the material's parameters
        if (material.setCoat) {
            const value = (key, unit, param) => { const r = result[key]; return !r ? param : r.kind === 'const' ? r.value : unit; };
            const ior = result.coatIor?.kind === 'const' ? 1 + 2 * result.coatIor.value : params.clearcoatIor;
            material.setCoat(value('coatColor', '#ffffff', params.clearcoatColor), ior, value('coatDarkening', 1, params.clearcoatDarkening),
                material.coatAnisotropy, THREE.MathUtils.radToDeg(material.coatAnisotropyRotation));
        }
        // transmission depth: a factor on the material's attenuation distance – a constant here, a map in the shaders
        // (material-manager.js set the distance before; thin walled = Infinity stays)
        const depth = result.transmissionDepth;
        if (depth?.kind === 'const' && !(params.thinWalled > 0)) material.attenuationDistance = params.attenuationDistance * Math.max(depth.value, 1e-3);
        material.alphaTest = result.alpha?.kind === 'tsl' ? 0.5 : def.render?.alphaTest || 0;
        material.userData.graphUvMode = !!result.domain;
        // the path tracer traces what it can of the graph itself (pt-graphs.js) – evaluated over the hit's UVs
        try {
            material.userData.ptGraph = entry.preview ? null : tracedGraph(textured.length ? this._evaluate(entry, true) : null,
                material, material.userData.ptGraph, key => SLOTS[key].map);
        } catch (err) {
            console.warn('[Material graph] path tracer:', err.message);
            material.userData.ptGraph = null;
        }
        for (const tex of Object.values(maps)) place(tex, entry, result);
        material.needsUpdate = true;
        // displacement height (its own input): its values are baked for the CPU even when no map needs a bake (an imported
        // material whose maps all pass through), and a displacement switched off is removed there too
        const dispWanted = result.displacement > 0 && result.displacementHeight?.kind === 'tsl';
        if (textured.length || ((dispWanted || material.userData.displacement) && !entry.preview)) this._schedule(entry);
    }

    /**
     * Apply and bake right away (no delay); resolves when the maps are there – material thumbnails of library
     * presets (entry = { material, def, preview: true }, not registered). Free the maps with release().
     */
    async applyNow(entry) {
        this.apply(entry);
        clearTimeout(this.pending.get(entry.def.id));
        this.pending.delete(entry.def.id);
        const run = this.queue.then(() => this._bake(entry));
        this.queue = run.catch(() => {});
        await run;
    }

    /**
     * Resolves once no bake of this material is scheduled, waiting or running – its sphere thumbnail renders after
     * that. Before, the thumbnail of a changed graph was rendered at once with the previous maps (the bake starts
     * BAKE_DELAY later), kept under the new graph's key, and nothing asked again when the new maps came: the preview of
     * the output node stayed behind (user: a checker into the colour, its fields changed – the sphere kept the old
     * ones). A change during the wait schedules a new run, which is waited for too (at most `timeout` ms).
     */
    async settled(id, timeout = 15000) {
        const end = performance.now() + timeout;
        while (performance.now() < end) {
            if (this.pending.has(id)) await new Promise(r => setTimeout(r, 40));
            else if (this.waiting.has(id) || this.baking.has(id)) await this.queue;
            else return;
        }
    }

    /** dispose the baked maps of a material that is thrown away (thumbnail of a preset) */
    release(material) {
        for (const tex of Object.values(material.userData.graphMaps || {})) tex.dispose();
        material.userData.graphMaps = {};
    }

    _schedule(entry) {
        const id = entry.def.id;
        if (this._stopped) return;
        clearTimeout(this.pending.get(id));
        this.pending.set(id, setTimeout(() => {
            this.pending.delete(id);
            // bake one after another (one bake target); one waiting run per material is enough – it bakes the graph
            // current when it starts
            if (this.waiting.has(id)) return;
            this.waiting.add(id);
            this.queue = this.queue.then(() => { this.waiting.delete(id); return this._bake(entry); })
                .catch(err => console.error('[Material graph] Baking failed:', err));
        }, BAKE_DELAY));
    }

    /** the player is gone: no more bakes (`baking` until the one running is done) */
    stop() {
        this._stopped = true;
        for (const timer of this.pending.values()) clearTimeout(timer);
        this.pending.clear();
    }

    async _bake(entry) {
        const id = entry.def.id;
        if (this._stopped) return;
        this.baking.add(id);
        try { await this._bakeMaps(entry); } finally { this.baking.delete(id); }
    }

    async _bakeMaps(entry) {
        const { material, def } = entry;
        const graph = def.graph;
        if (!graph) {
            if (material.userData.displacement && !entry.preview) { material.userData.displacement = null; this.onDisplacement?.(entry); }
            return;
        }
        const images = await this._imageTextures(graph);
        const result = evaluateGraph(graph, images, def.render?.maps, { domain: this._domain(entry) });
        const maps = material.userData.graphMaps ||= {};
        const sigs = material.userData.graphSigs ||= {};
        const means = material.userData.graphMeans ||= {};
        // mean of a baked map for the locked value fields (anisotropy maps: the strength in blue)
        const mean = (key, slot, sig) => {
            if (RELIEF.has(key) || means[key]?.sig === sig) return;
            const channel = key === 'anisotropyMap' || key === 'coatAnisotropyMap' ? 2 : null;
            means[channel !== null ? key.replace('Map', '') : key] = { sig, value: meanOf(maps[key], slot, channel) };
        };
        let changed = false;
        for (const [key, slot] of Object.entries(SLOTS)) {
            const r = result[key];
            if (!r || r.kind !== 'tsl') continue;
            // surface length per UV unit: measured on the meshes in the scene – while they are not there yet (an import
            // bakes before its model is added), as the import measured it
            const metric = !entry.preview && (r.placement || result.domain) ? this.uvMetric(material) ?? def.render?.uvLength ?? null : null;
            const slopes = RELIEF.has(key) ? reliefSlopes(result, r, metric) : null;
            // meshes placed mirrored (pbrt's left-handed scenes): both renderers build the bitangent as normal × tangent,
            // which the mirror turns against the texture's v – the v slope turned keeps the relief the right way up
            if (slopes && def.render?.mirrored) slopes.ky = -slopes.ky;
            const sig = (slopes ? `${r.sig}|${slopes.kx.toPrecision(5)}|${slopes.ky.toPrecision(5)}` : r.sig) + '|' + r.size + (result.domain ? '|' + JSON.stringify(result.domain) : '')
                + (r.placement ? '|' + JSON.stringify(r.placement) : '');
            if (maps[key] && sigs[key] === sig) {
                material[slot.map] = maps[key];   // unchanged -> keep the existing texture
                mean(key, slot, sig);
                continue;
            }
            if (entry.def.graph !== graph) return;   // changed in the meantime -> a new run follows
            const tex = slopes
                ? await this.baker.bakeNormal(r.node, slopes.kx, slopes.ky, r.size)
                : await this.baker.bake(r.node, slot.alpha ? 'floatA' : r.type, { srgb: !!slot.srgb, size: r.size });
            if (entry.def.graph !== graph) { tex.dispose(); return; }   // changed in the meantime
            maps[key]?.dispose();
            place(tex, entry, result, r.placement);
            maps[key] = tex;
            sigs[key] = sig;
            material[slot.map] = tex;
            if (key === 'sheen') material.sheenColor.set('#ffffff');
            mean(key, slot, sig);
            changed = true;
        }
        // displacement (displacement.js): the height's values on the CPU – the meshes are moved there
        if (!entry.preview) {
            const h = result.displacementHeight;   // its own input since graph version 2 (material-graph.js migrateGraph)
            const want = result.displacement > 0 && h?.kind === 'tsl';
            const size = want ? Math.min(h.size, 2048) : 0;
            const dsig = want ? `${h.sig}|${size}|${result.size}|${result.domain ? JSON.stringify(result.domain) : ''}|${h.placement ? JSON.stringify(h.placement) : ''}` : '';
            const old = material.userData.displacement;
            if (!want) {
                if (old) { material.userData.displacement = null; this.onDisplacement?.(entry); }
            } else if (old?.sig === dsig) {
                if (old.amount !== result.displacement || old.mid !== result.displacementMid) {
                    material.userData.displacement = { ...old, amount: result.displacement, mid: result.displacementMid };
                    this.onDisplacement?.(entry);
                }
            } else {
                const data = await this.baker.bakeHeight(h.node, size);
                if (entry.def.graph !== graph) return;   // changed in the meantime
                const d = result.domain;
                // a height picture from the file lies as it is placed (material-graph.js: placement)
                const repeat = h.placement?.repeat ?? (d ? [1 / (d.max[0] - d.min[0]), 1 / (d.max[1] - d.min[1])] : [UV_TILE / result.size, UV_TILE / result.size]);
                const offset = h.placement?.offset ?? (d ? [-d.min[0] * repeat[0], -d.min[1] * repeat[1]] : [0, 0]);
                material.userData.displacement = { sig: dsig, data, n: size, repeat, offset, clamp: !!d, amount: result.displacement, mid: result.displacementMid, tile: h.placement ? UV_TILE / Math.max(h.placement.repeat[0], 1e-6) : result.size };
                this.onDisplacement?.(entry);
            }
        }
        if (!changed) return;
        material.needsUpdate = true;
        // a preview material (library thumbnail) is not in the scene – the path tracer must not restart for it
        if (!entry.preview) this.onBaked(entry);
    }

    /**
     * Preview of one node output for the node editor (graph of `def`): { size, pixels } (RGBA, sRGB, top row first) or
     * { color: [r, g, b] } (sRGB 0..1) for a constant; null if there is nothing. Baked in the queue with the maps;
     * the last results are kept by signature (unchanged nodes come back at once).
     */
    async previewNode(def, nodeId, port, size = 128) {
        const sig = nodeSignature(def.graph, nodeId, port, def.render?.maps) + '|' + size;
        const cache = this.previews ??= new Map();
        if (cache.has(sig)) return cache.get(sig);
        const run = async () => {
            const images = await this._imageTextures(def.graph);
            const r = evaluateNode(def.graph, nodeId, port, images, def.render?.maps, { bakeSize: size });
            if (!r) return null;
            if (r.isConst) {
                const c = r.type === 'float' ? [r.value, r.value, r.value] : r.value.clone().convertLinearToSRGB().toArray();
                return { color: c.map(v => Math.min(Math.max(v, 0), 1)) };
            }
            // values as plain grey (0.5 = middle grey), colours sRGB-encoded like the colour maps
            // the bake starts at v = 0 (texture order, bottom row first) – flipped for the canvas (top row first),
            // otherwise pictures stood on their head in the node while the material showed them upright
            const pixels = await this.baker.bakePixels(r.node, r.type, { srgb: r.type === 'color', size });
            return { size, pixels: flipRows(pixels, size) };
        };
        const job = this.queue.then(async () => {
            this.previewing++;
            try { return await run(); } finally { this.previewing--; }
        });
        this.queue = job.catch(() => {});
        const res = await job;
        cache.set(sig, res);
        if (cache.size > 64) cache.delete(cache.keys().next().value);   // oldest first
        return res;
    }

    /**
     * For the MaterialX export (graph-mtlx.js) of `def`'s graph: single node outputs as constants or baked pictures
     * (tile mode, the material's bake size). bake → { size, pixels } (RGBA 8 bit, bottom row first; colours sRGB) or null.
     */
    async exportEnv(def) {
        const graph = def.graph;
        const images = await this._imageTextures(graph);
        const size = bakeResolution(graph.nodes.find(n => n.type === 'output')?.params?.resolution) || BAKE_SIZE;
        const evaluate = (nodeId, port) => evaluateNode(graph, nodeId, port, images, def.render?.maps, { bakeSize: size });
        return {
            size,
            evaluate,
            bake: (nodeId, port, type) => {
                const r = evaluate(nodeId, port);
                if (!r || r.isConst) return Promise.resolve(null);
                const job = this.queue.then(async () => ({ size, pixels: await this.baker.bakePixels(r.node, type === 'float' ? 'float' : 'color', { srgb: type === 'color', size }) }));
                this.queue = job.catch(() => {});
                return job;
            },
            image: nodeId => graph.nodes.find(n => n.id === nodeId)?.params?.image || null,
        };
    }

    // the graph's result with the images loaded so far; traced: over the hit's UVs for the path tracer (pt-graphs.js)
    _evaluate(entry, traced = false) {
        const graph = entry.def.graph;
        return evaluateGraph(graph, this._imageTexturesSync(graph), entry.def.render?.maps, { domain: this._domain(entry), traced });
    }

    // UV mode: the bake domain (UV range of the meshes with this material; preview sphere 0..1) + tile scale; else null
    _domain(entry) {
        const graph = entry.def.graph;
        if (!isUvMode(graph)) return null;
        const d = (!entry.preview && this.uvDomain(entry.material)) || { min: [0, 0], max: [1, 1] };
        const size = graph.nodes.find(n => n.type === 'output')?.params?.size ?? 100;
        // a hair of margin so the clamped edge texels are not on the outermost vertices
        const pad = [0, 1].map(i => Math.max(1e-6, (d.max[i] - d.min[i]) * 0.002));
        return { min: [d.min[0] - pad[0], d.min[1] - pad[1]], max: [d.max[0] + pad[0], d.max[1] + pad[1]], scale: UV_TILE / size };
    }

    // Dispose baked maps. fallback undefined: put the imported texture (glTF/.fbx) back
    // (material without graph), otherwise this value – apply() sets the map itself afterwards anyway.
    _clearMaps(material, keys, fallback) {
        const maps = material.userData.graphMaps || {};
        for (const key of keys) {
            if (!maps[key]) continue;
            if (material[SLOTS[key].map] === maps[key]) {
                setMap(material, SLOTS[key].map, fallback !== undefined ? fallback : material.userData.importMaps?.[SLOTS[key].map] ?? null);
            }
            maps[key].dispose();
            delete maps[key];
            delete material.userData.graphSigs?.[key];
            material.needsUpdate = true;
        }
    }

    // image textures: for the synchronous evaluation only those already loaded
    _imageTexturesSync(graph) {
        const out = new Map();
        for (const n of graph.nodes) {
            if (hasImage(n) && this.images.get(n.params.image)?.loaded) {
                out.set(n.id, this.images.get(n.params.image).loaded);
            }
        }
        return out;
    }

    async _imageTextures(graph) {
        const out = new Map();
        for (const n of graph.nodes) {
            const url = hasImage(n) && n.params.image;
            if (!url) continue;
            let entry = this.images.get(url);
            if (!entry) {
                entry = { promise: loadImageTexture(url) };
                entry.promise.then(t => { entry.loaded = t; });
                this.images.set(url, entry);
            }
            out.set(n.id, await entry.promise);
        }
        return out;
    }
}

// placement of a baked map on the model's UVs. Tile mode: repeat = UV_TILE mm per UV unit (box UVs) / mm per baked
// tile; preview sphere (0..1 UVs around and from pole to pole): one tile across the visible half, square.
// UV mode: the texture spans the bake domain once (clamped at its edges)
function place(tex, entry, result, placement = null) {
    const d = placement ? null : result.domain;
    const wrap = d ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    if (tex.wrapS !== wrap || tex.wrapT !== wrap) { tex.wrapS = tex.wrapT = wrap; tex.needsUpdate = true; }
    if (placement) {
        // a picture from the file (bump map): where the picture itself lies on the model
        tex.repeat.fromArray(placement.repeat);
        tex.offset.fromArray(placement.offset);
    } else if (d) {
        const sx = 1 / (d.max[0] - d.min[0]), sy = 1 / (d.max[1] - d.min[1]);
        tex.repeat.set(sx, sy);
        tex.offset.set(-d.min[0] * sx, -d.min[1] * sy);
    } else {
        tex.repeat.copy(entry.preview ? new THREE.Vector2(2, 1) : new THREE.Vector2(UV_TILE / result.size, UV_TILE / result.size));
        tex.offset.set(0, 0);
    }
}

/**
 * Slopes of a relief bake (bakeNormal kx / ky): height (mm) / (2 × texel size in mm) along u and v.
 * @param result  evaluateGraph's result (reliefHeight, size = tile mm, domain in UV mode)
 * @param r       the relief input's bake ({ size, placement? })
 * @param metric  mm per UV unit on the meshes (a placed picture from the file, UV mode); null → UV_TILE mm, as box UVs
 */
export function reliefSlopes(result, r, metric = null) {
    const h = Number(result.reliefHeight) || 0, n = r.size || BAKE_SIZE;   // negative: sunk
    let tx, ty;   // texel size in mm
    if (r.placement) {
        const len = metric > 0 ? metric : UV_TILE;   // without meshes (preview): one UV unit = UV_TILE mm, as the box UVs
        tx = len / Math.max(Math.abs(r.placement.repeat[0]), 1e-6) / n;
        ty = len / Math.max(Math.abs(r.placement.repeat[1]), 1e-6) / n;
    } else if (result.domain) {
        const d = result.domain, len = metric > 0 ? metric : UV_TILE;
        tx = (d.max[0] - d.min[0]) * len / n;
        ty = (d.max[1] - d.min[1]) * len / n;
    } else tx = ty = (result.size || 100) / n;
    return { kx: h / (2 * Math.max(tx, 1e-9)), ky: h / (2 * Math.max(ty, 1e-9)) };
}

// mean of a baked map (DataTexture, 8 bit, every few texels): a colour map as a colour (sRGB-coded → linear), a value
// map its grey (or alpha – floatA maps), `channel` one channel 0–3; undefined without pixels
function meanOf(tex, slot = {}, channel = null) {
    const data = tex?.image?.data, n = tex?.image?.width;
    if (!data || !n) return undefined;
    const step = Math.max(1, Math.floor(n / 64));
    const sum = [0, 0, 0, 0];
    let count = 0;
    for (let y = 0; y < n; y += step) for (let x = 0; x < n; x += step, count++) for (let c = 0; c < 4; c++) sum[c] += data[(y * n + x) * 4 + c];
    const m = sum.map(v => v / count / 255);
    if (channel !== null) return m[channel];
    if (slot.srgb) return new THREE.Color().setRGB(m[0], m[1], m[2], THREE.SRGBColorSpace);
    return slot.alpha ? m[3] : m[0];
}

// RGBA pixels (size², bottom row first) -> top row first
function flipRows(pixels, size) {
    const row = size * 4, out = new Uint8Array(pixels.length);
    for (let y = 0; y < size; y++) out.set(pixels.subarray(y * row, (y + 1) * row), (size - 1 - y) * row);
    return out;
}

function setMap(material, key, texture) {
    if (material[key] !== texture) material[key] = texture;
}

function setProp(material, prop, value) {
    const target = material[prop];
    if (target?.isColor) {
        if (value?.isColor) target.copy(value); else target.set(value);
    } else {
        material[prop] = typeof value === 'number' ? value : Number(value);
    }
}
