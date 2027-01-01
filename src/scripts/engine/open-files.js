// Files dropped into the window or chosen: which of them are models, scenes, HDRIs, materials, libraries, issues – and where
// each goes. Own material libraries: opening, packing, assigning by name (notes/material-library.md).

import { t } from '../i18n.js';
import { SPLAT_EXTENSIONS } from '../splat/splat-extensions.js';
import * as libraries from '../material-libraries.js';
import { textureBlob, textureSettings } from '../material-transfer.js';
import { debugLog } from '../log.js';
import * as dialogs from '../dialog.js';
import { baseMaterialName } from '../material-manager.js';
import * as THREE from 'three/webgpu';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createOpenFiles(ctx) {
    const {
        MAIN_EXTENSIONS, extOf, choiceDialog, STEP_EXTENSIONS, showError, materialManager, toUi, flashStatus, APP_MODE,
        hideProgress, materialPanel, showProgress, graphApplier, history, allModelMeshes, assignMaterial, selectionMaterials,
        environment, showStatus, sceneHasModels, hdriError, showProperties, camera, controls, BCF_EXTENSIONS, openBcfFile,
        relinkFiles, lightApi, openJsonFile, closeBcf, openSceneFile, assetRows, classifyModel, extraModels, keepSceneInfo,
        openModel, addModel,
    } = ctx;

    // Several model files at once: one model per main file (STEP/glTF/GLB/.fbx); textures/.bin go with every
    // glTF/.fbx (resolved by path/name). Sorted by name.
    function modelsFromFiles(files) {
        // USD layers (.usd/.usda/.usdc): a scene is usually a folder of layers referencing each other – one root layer is
        // the model, the others go with it (usd-importer.js loads the referenced ones)
        const usdRoot = usdRootLayer(files);
        // .bip: .fbx files of the same drop are its sources of geometry (bip/bip-source.js), no models of their own
        const bip = files.some(f => extOf(f.path) === 'bip');
        const isMain = f => MAIN_EXTENSIONS.includes(extOf(f.path)) && !(bip && extOf(f.path) === 'fbx') && (!USD_LAYER_EXTENSIONS.includes(extOf(f.path)) || f === usdRoot);
        const mains = files.filter(isMain).sort((a, b) => a.path.localeCompare(b.path));
        const rest = files.filter(f => !isMain(f));
        return mains.map(main => modelFromFiles([main, ...rest])).filter(Boolean);
    }
    const USD_LAYER_EXTENSIONS = ['usd', 'usda', 'usdc'];
    // pbrt (pbrt/): a scene folder holds the scene files (with WorldBegin – often several, one per camera), the files they
    // include, PLY meshes, textures. One scene file is the model (several: the user picks one), the rest are its files – the
    // PLY meshes are no models of their own then. null = no pbrt scene, false = cancelled.
    async function pbrtSceneOf(files) {
        const scenes = files.filter(f => extOf(f.path) === 'pbrt');
        if (!scenes.length) return null;
        const isScene = async f => {
            const head = await f.file.slice(0, 4 << 20).text().catch(() => '');
            return /(^|\s)WorldBegin(\s|$)/m.test(head.replace(/#[^\n]*/g, ''));
        };
        const roots = [];
        for (const f of scenes) if (await isScene(f)) roots.push(f);
        const depth = f => f.path.split('/').length;
        const pool = (roots.length ? roots : scenes).sort((a, b) => depth(a) - depth(b) || a.path.localeCompare(b.path));
        let main = pool[0];
        if (roots.length > 1) {
            const choices = pool.slice(0, 12);
            main = await choiceDialog({
                icon: 'info', title: t('import.pbrt.choose.title'), message: t('import.pbrt.choose.message', { count: roots.length }), list: true,
                buttons: [...choices.map((f, i) => ({ label: f.path.split('/').pop().replace(/\.pbrt$/i, ''), value: f, kind: i ? 'secondary' : 'primary' })),
                    { label: t('dialog.cancel'), value: null, kind: 'cancel', cancel: true }],
            });
            if (!main) return false;
        }
        return { main, files };
    }
    // root layer of dropped USD files: the one highest up in the folders; then the one named like its folder; then the
    // largest (a stage file next to component layers)
    function usdRootLayer(files) {
        const layers = files.filter(f => USD_LAYER_EXTENSIONS.includes(extOf(f.path)));
        if (!layers.length) return null;
        const depth = f => f.path.split('/').length;
        const stem = p => p.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
        const folderNamed = f => { const parts = f.path.split('/'); return parts.length > 1 && stem(f.path) === parts[parts.length - 2].toLowerCase(); };
        return layers.sort((a, b) => depth(a) - depth(b) || Number(folderNamed(b)) - Number(folderNamed(a)) || (b.file.size || 0) - (a.file.size || 0))[0];
    }
    function modelFromFiles(files) {
        // main file: STEP before glTF/GLB before .fbx; the rest (textures, .bin) is passed along
        const main = MAIN_EXTENSIONS.map(ext => files.find(f => extOf(f.path) === ext)).find(Boolean);
        // USD: the root layer chosen above (modelsFromFiles passes it first), not just any layer of the folder
        if (main && USD_LAYER_EXTENSIONS.includes(extOf(main.path)) && USD_LAYER_EXTENSIONS.includes(extOf(files[0].path))) return modelFromFilesWith(files[0], files);
        if (!main) return null;
        return modelFromFilesWith(main, files);
    }
    function modelFromFilesWith(main, files) {
        const name = main.path.split('/').pop();
        if (STEP_EXTENSIONS.includes(extOf(name))) return { name, type: 'step', url: null, content: null, file: main.file };
        if (SPLAT_EXTENSIONS.includes(extOf(name))) return { name, type: 'splat', main: main.file, files: [] };
        // paths relative to the main file's folder (glTF references .bin/textures relatively)
        const dir = main.path.includes('/') ? main.path.slice(0, main.path.lastIndexOf('/') + 1) : '';
        return {
            name, type: 'mesh', main: main.file,
            files: files.filter(f => f !== main).map(f => ({ path: f.path.startsWith(dir) ? f.path.slice(dir.length) : f.path, file: f.file })),
        };
    }

    async function importMaterialFiles(files) {
        let res;
        try {
            res = await (await import('../materialx.js')).readMaterialFiles(files);
        } catch (err) {
            showError(err, { title: t('materials.mtlx.importError') });
            return null;
        }
        if (res.defs.length) {
            const entries = res.defs.map(d => materialManager.create(d));
            toUi.openMaterial(entries[0].def.id, 'scene');
            flashStatus(t('materials.mtlx.imported', { count: entries.length }), 4000);
        } else if (res.used.size) {
            showError(new Error(t('materials.mtlx.noMaterial')), { title: t('materials.mtlx.importError') });
        }
        const left = files.filter(f => !res.used.has(f));
        // textures of the .mtlx that it did not name stay unused – only models go on
        return left.some(f => MAIN_EXTENSIONS.includes(extOf(f.path))) || !res.used.size ? left : null;
    }

    const isMaxLibrary = f => extOf(f.path) === 'mat';

    async function openLibraryFiles(files) {
        const packages = [];
        for (const f of files) if (extOf(f.path) === 'zip' && await libraries.isLibraryPackage(f.file)) packages.push(f);
        const mats = files.filter(isMaxLibrary);
        let last = null;
        for (const f of packages) {
            try {
                last = await libraries.loadLibraryBytes(await f.file.arrayBuffer(), { persist: APP_MODE });
                flashStatus(t('materials.libraries.loaded', { name: last.name, count: last.materials.length }), 4000);
            } catch (err) { showError(err, { title: t('materials.libraries.loadError') }); }
        }
        const pictures = files.filter(f => !packages.includes(f) && !mats.includes(f));
        for (const f of mats) {
            try { last = await convertMaxLibrary(f, pictures) ?? last; } catch (err) { hideProgress(); showError(err, { title: t('materials.libraries.loadError') }); }
        }
        if (last) materialPanel?.showLibrary(`lib:${last.id}`);
        // the pictures belonged to the .mat; only models go on
        return files.filter(f => !packages.includes(f) && !mats.includes(f) && (!mats.length || MAIN_EXTENSIONS.includes(extOf(f.path))));
    }

    const slug = name => String(name).toLowerCase().replace(/ß/g, 'ss').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'material';
    const uniqueId = (base, taken) => { let id = base, n = 2; while (taken.has(id)) id = `${base}-${n++}`; taken.add(id); return id; };
    // id of a library made from a file: from its name (converting the same file again replaces it – the next revision)
    const libraryIdFor = name => {
        let h = 2166136261;
        for (const c of name.toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        return `file-${(h >>> 0).toString(36)}`;
    };
    // a texture's picture for a package: the original file where known, else drawn as PNG; settings as written
    async function packagePicture(tex, original, files, pictures, prefix, key = null) {
        const source = key ?? original ?? tex.source ?? tex;   // the same file under two textures (other tiling): once
        if (!pictures.has(source)) {
            let blob = original ?? null;
            let name = (tex.name || 'texture').replace(/[\\/]/g, '_');
            if (!blob) { blob = await textureBlob(tex); name = name.replace(/\.[^.]+$/, '') + '.png'; }
            if (!blob) return null;
            let path = `textures/${prefix}${name}`, n = 2;
            while (files.has(path)) path = `textures/${prefix}${n++}_${name}`;
            files.set(path, blob);
            pictures.set(source, path);
        }
        const s = textureSettings(tex);
        return { file: pictures.get(source), colorSpace: s.colorSpace, flipY: s.flipY, wrapS: s.wrapS, wrapT: s.wrapT, channel: s.channel, rotation: s.rotation, repeat: s.repeat, offset: s.offset, center: s.center };
    }
    const RENDER_KEYS = ['reliefHeight', 'uvLength', 'side', 'alphaTest', 'transparent', 'normalScale', 'bumpScale', 'vertexColors'];
    const renderOf = r => { const o = Object.fromEntries(RENDER_KEYS.filter(k => r?.[k] != null).map(k => [k, r[k]])); return Object.keys(o).length ? o : undefined; };

    async function convertMaxLibrary(f, pictures) {
        showProgress(t('materials.libraries.converting', { name: f.path.split('/').pop() }));
        const { readMaxLibrary } = await import('../mesh-importer.js');
        const { createImportGraph } = await import('../material-graph.js');
        const source = { main: f.file, name: f.path.split('/').pop(), files: pictures };
        const res = await readMaxLibrary(source, { onStatus: (text, fr) => showProgress(text, fr) });
        const name = source.name.replace(/\.mat$/i, '');
        const id = libraryIdFor(name);
        const files = new Map(), pics = new Map(), taken = new Set();
        const materials = [];
        for (const def of res.materials) {
            const mat = { id: uniqueId(slug(def.name), taken), name: def.name, params: def.params };
            const maps = {};
            for (const [slot, tex] of Object.entries(def.render.maps)) {
                const m = await packagePicture(tex, res.files.get(tex), files, pics, '');
                if (m) maps[slot] = m;
            }
            if (Object.keys(maps).length) {
                mat.maps = maps;
                mat.graph = createImportGraph(def.render.maps, null, { reliefHeight: def.render.reliefHeight ?? null });
            }
            mat.render = renderOf(def.render);
            materials.push(mat);
        }
        const revision = (libraries.getLibrary(id)?.revision ?? 0) + 1;
        const bytes = await libraries.writeLibraryPackage({ id, name, revision, materials, files, generator: `RINDR ${__APP_VERSION__}` });
        const lib = await libraries.loadLibraryBytes(bytes.buffer, { persist: APP_MODE });
        hideProgress();
        flashStatus(t('materials.libraries.converted', { name, count: materials.length, missing: res.missing.length }), 6000);
        if (res.missing.length) debugLog('[Libraries] pictures missing:', res.missing.join(', '));
        return lib;
    }

    async function saveLibraryPackage(suggested, build) {
        const desc = t('materials.libraries.fileType');
        if (window.showSaveFilePicker) {
            let handle;
            try { handle = await window.showSaveFilePicker({ suggestedName: suggested, types: [{ description: desc, accept: { 'application/zip': ['.zip'] } }] }); } catch (e) { if (e.name === 'AbortError') return null; throw e; }
            const bytes = await build(handle.name.replace(/\.rindr-lib\.zip$|\.zip$/i, ''));
            const w = await handle.createWritable();
            await w.write(bytes);
            await w.close();
            return handle.name;
        }
        const { saveFile } = await import('../hdri/hdri-export.js');
        await saveFile(await build(suggested.replace(/\.rindr-lib\.zip$/i, '')), suggested, 'application/zip', desc);
        return suggested;
    }

    async function buildSceneLibrary(name, { id = null, revision = 1 } = {}) {
        const entries = materialManager.list.filter(e => e.def.source !== 'step');
        const files = new Map(), pics = new Map(), taken = new Set();
        const materials = [];
        for (const entry of entries) {
            const { def } = entry;
            await graphApplier.settled(def.id);
            const json = materialManager.toJSON([def.id], { textures: false }).materials[0];
            const mat = { id: uniqueId(def.library?.material || slug(def.name), taken), name: def.name, params: json.params, graph: json.graph || undefined };
            const maps = {};
            for (const [slot, tex] of Object.entries(def.render?.maps || {})) {
                if (!tex?.isTexture) continue;
                const key = def.library?.maps?.[slot];
                const data = key && libraries.pictureData(key);
                const original = data ? await (await fetch(data)).blob() : null;
                if (original && !tex.name) tex.name = key.split('/').pop();
                const m = await packagePicture(tex, original, files, pics, '', key || null);
                if (m) maps[slot] = m;
            }
            if (Object.keys(maps).length) mat.maps = maps;
            mat.render = renderOf(def.render);
            const preview = materialPanel?.thumbUrl(def.id, 256);
            if (preview) {
                try { files.set(`previews/${mat.id}.png`, await (await fetch(preview)).blob()); mat.preview = `previews/${mat.id}.png`; } catch { /* without */ }
            }
            materials.push(mat);
        }
        return libraries.writeLibraryPackage({ id: id || globalThis.crypto?.randomUUID?.() || `lib-${Date.now().toString(36)}`, name, revision, materials, files, generator: `RINDR ${__APP_VERSION__}` });
    }

    async function exportSceneLibrary() {
        const entries = materialManager.list.filter(e => e.def.source !== 'step');
        if (!entries.length) { flashStatus(t('materials.libraries.nothing'), 3000); return; }
        const origins = new Set(entries.map(e => e.def.library?.id ?? null));
        const only = origins.size === 1 && [...origins][0] ? entries[0].def.library : null;
        const known = only && libraries.getLibrary(only.id);
        const base = only ? { id: only.id, name: known?.name ?? only.name, revision: Math.max(known?.revision ?? 0, only.revision ?? 0) + 1 } : null;
        const suggested = `${base?.name || ctx.model?.name.replace(/\.[^.]+$/, '') || 'RINDR'}${libraries.LIBRARY_EXTENSION}`;
        flashStatus(t('materials.libraries.exporting'), 2000);
        try {
            const saved = await saveLibraryPackage(suggested, name => buildSceneLibrary(name, base ? { id: base.id, revision: base.revision } : {}));
            if (saved) flashStatus(t('materials.libraries.exported', { name: saved }), 4000);
        } catch (err) { showError(err, { title: t('materials.libraries.exportError') }); }
    }

    async function libraryAction(action, id) {
        const lib = libraries.getLibrary(id);
        if (!lib) return;
        if (action === 'assign') return assignLibraryByName(id);
        if (action === 'save') {
            try {
                const bytes = await libraries.libraryBytes(id);
                const { saveFile } = await import('../hdri/hdri-export.js');
                if (bytes && await saveFile(bytes, `${lib.name}${libraries.LIBRARY_EXTENSION}`, 'application/zip', t('materials.libraries.fileType'))) flashStatus(t('materials.libraries.exported', { name: `${lib.name}${libraries.LIBRARY_EXTENSION}` }), 4000);
            } catch (err) { showError(err, { title: t('materials.libraries.exportError') }); }
            return;
        }
        if (action === 'remove') {
            const ok = await dialogs.confirmDialog({ title: t('materials.libraries.removeConfirmTitle'), message: t('materials.libraries.removeConfirm', { name: lib.name }), confirmLabel: t('materials.libraries.remove'), danger: true });
            if (ok) await libraries.removeLibrary(id);
        }
    }

    function assignLibraryByName(id) {
        const lib = libraries.getLibrary(id);
        if (!lib) return 0;
        const norm = n => baseMaterialName(String(n || '')).trim().toLowerCase();
        const byName = new Map();
        for (const m of lib.materials) if (!byName.has(norm(m.name))) byName.set(norm(m.name), m);
        let count = 0;
        history.transaction(t('materials.libraries.assignUndo'), () => {
            for (const entry of materialManager.list) {
                const m = byName.get(norm(entry.def.name));
                // the library's own material in its current revision stays; an older revision's copy is replaced
                if (!m || (entry.def.libraryId === libraries.libraryPresetId(id, m.id) && entry.def.library?.revision === lib.revision)) continue;
                const target = materialManager.fromLibrary(libraries.libraryPresetId(id, m.id));
                if (!target) continue;
                for (const mesh of allModelMeshes()) if (mesh.material?.userData?.materialId === entry.def.id) assignMaterial(mesh, target.def.id, { force: true, quiet: true });
                materialManager.remove(entry.def.id);
                count++;
            }
        });
        if (materialPanel?.current && !materialManager.get(materialPanel.current)) materialPanel.current = null;
        toUi.selectionMaterials(selectionMaterials(), { select: false });
        toUi.tree();
        flashStatus(count ? t('materials.libraries.assigned', { count, name: lib.name }) : t('materials.libraries.assignedNone', { name: lib.name }), 4000);
        return count;
    }

    async function exportMaterialX(id) {
        const entry = materialManager.get(id);
        if (!entry) return;
        flashStatus(t('materials.mtlx.exporting'), 2000);
        try {
            await graphApplier.settled(id);   // the maps of its node graph baked
            // the sphere picture of the node editor's size – rendered on request, waited for a few seconds
            let preview = materialPanel?.thumbUrl(id, 256);
            for (let i = 0; !preview && i < 25; i++) { await new Promise(r => setTimeout(r, 200)); preview = materialPanel?.thumbUrl(id, 256); }
            const { exportMaterialPackage } = await import('../materialx.js');
            const graphEnv = entry.def.graph ? await graphApplier.exportEnv(entry.def) : null;   // node graph as MaterialX nodes
            const pkg = await exportMaterialPackage(entry, { preview, json: materialManager.toJSON([id]).materials[0], version: __APP_VERSION__, graphEnv });
            const { saveFile } = await import('../hdri/hdri-export.js');
            if (await saveFile(pkg.bytes, pkg.name, 'application/zip', t('materials.mtlx.fileType'))) flashStatus(t('materials.mtlx.exported', { name: pkg.name }), 4000);
        } catch (err) {
            showError(err, { title: t('materials.mtlx.exportError') });
        }
    }

    const HDRI_EXTENSIONS = ['hdr', 'exr'];

    async function openHdriFile(file) {
        const before = environment.hdri, wasOn = environment.on;
        const bgBefore = environment.background;
        environment.on = true;
        let ok;
        try {
            ok = await environment.selectFile(file);
        } catch (err) {
            environment.on = wasOn;
            environment.apply();
            console.error(`HDRI ${file.name}: ${err.message}`);
            showStatus(t('sceneState.hdriError', { name: file.name, message: err.message }));
            return;
        }
        if (!ok) return;   // another HDRI was chosen meanwhile
        if (ctx.missingHdri?.toLowerCase() === file.name.toLowerCase()) ctx.missingHdri = null;
        // no model yet: shown as the background, the view turnable around the camera's spot (user: "then the HDRI should be
        // shown right away") – it stays as it is when a model follows
        const preview = !sceneHasModels();
        if (preview) showHdriPreview();
        const bgAfter = environment.background;
        const load = (name, on, bg) => {
            environment.on = on;
            environment.background = bg;
            return environment.select(name).catch(err => hdriError(name, err));
        };
        history.record({ label: t('properties.environment.undo.hdri'), undo: () => load(before, wasOn, bgBefore), redo: () => load(file.name, true, bgAfter) });
        toUi.tree();
        if (ctx.selection?.kind === 'environment') showProperties();
        ctx.assetsWindow.render();
        ctx.updateAssetsTool();
        flashStatus(t('status.hdriDropped', { name: file.name }), 4000);
    }

    // an HDRI in the empty scene: as the background (plain panorama), the camera a step away from its target – it sat on it
    // (nothing to frame yet), so dragging turned nothing
    function showHdriPreview() {
        environment.background = true;
        if (camera.position.distanceTo(controls.target) < 1e-6) {
            camera.position.copy(controls.target).add(new THREE.Vector3(0, 0, 1));
            controls.update();
        }
        environment.apply();
    }

    async function openFiles(files, { side = 'add', relink = false } = {}) {
        // own material libraries (.rindr-lib.zip) and MAX material libraries (.mat with their pictures)
        if (files.some(f => isMaxLibrary(f) || /\.rindr-lib\.zip$/i.test(f.path) || extOf(f.path) === 'zip')) {
            const before = files.length;
            files = await openLibraryFiles(files);
            if (!files.length && before) return;
        }
        // MaterialX (.mtlx with its textures) and material packages (.zip): into the scene's materials
        if (files.some(f => ['mtlx', 'zip'].includes(extOf(f.path)) || /\.rindr\.json$/i.test(f.path))) {
            files = await importMaterialFiles(files);
            if (!files) return;
        }
        // BCF issues (.bcfzip): into the issue window; models dropped along with them load as usual
        // (with RINDR's scene or IFC names in the headers it opens like a scene – the other files serve as its assets)
        const bcfFile = files.find(f => BCF_EXTENSIONS.includes(extOf(f.path)));
        if (bcfFile) {
            files = files.filter(f => f !== bcfFile);
            if (await openBcfFile(bcfFile.file, files) || !files.length) return;
        }
        if (relink) { relinkFiles(files); return; }
        // IES profiles (.ies): a new IES light each (user: "dropped IES files become lights right away"; another profile
        // for an existing light: "File…" in its panel)
        const iesFiles = files.filter(f => extOf(f.path) === 'ies');
        if (iesFiles.length) {
            for (const f of iesFiles) await lightApi.openIes(f.file);
            files = files.filter(f => !iesFiles.includes(f));
            if (!files.length) return;
        }
        // HDRIs (.hdr/.exr) on their own: the environment (the first one). Dropped with a model they stay its files
        // (textures, e.g. of a USD scene)
        if (files.length && files.every(f => HDRI_EXTENSIONS.includes(extOf(f.path)))) {
            if (files.length > 1) flashStatus(t('status.hdriOne', { name: files[0].path.split(/[\\/]/).pop() }), 5000);
            openHdriFile(files[0].file);
            return;
        }
        // scene/material files (.json) – with or without a model
        const jsonFile = files.find(f => extOf(f.path) === 'json' && !/\.gltf$/i.test(f.path));
        const state = jsonFile ? await openJsonFile(jsonFile.file) : null;
        // the .fbx an opened .bip still waits for, dropped on its own: linked, not opened as a model
        if (!jsonFile && files.length && files.every(f => extOf(f.path) === 'fbx')) {
            const waiting = new Set(assetRows().filter(r => r.status === 'missing' && r.kind === 'file').map(r => r.name.toLowerCase()));
            if (files.every(f => waiting.has(f.path.split('/').pop().toLowerCase()))) { relinkFiles(files); return; }
        }
        // a pbrt scene folder: one scene file is the model, everything else of the drop belongs to it
        const pbrt = await pbrtSceneOf(files.filter(f => f !== jsonFile));
        if (pbrt === false) return;   // choice cancelled
        const models = pbrt ? [modelFromFilesWith(pbrt.main, pbrt.files)] : modelsFromFiles(files.filter(f => f !== jsonFile));
        if (jsonFile && !models.length) {
            // (a scene without models – a studio – with its HDRI dropped along: the files serve as its assets)
            if (state) { closeBcf(); await openSceneFile(state, files.filter(f => f !== jsonFile)); }
            return;
        }
        if (!models.length && assetRows().some(r => r.status === 'missing')) {
            relinkFiles(files);
            return;
        }
        if (!models.length) {
            const exts = [...new Set(files.map(f => '.' + extOf(f.path)))].join(', ');
            showStatus(t('status.unsupportedFormat', { extensions: exts }));
            return;
        }
        // with a scene file: the scene is opened, the dropped files serve as its assets
        if (state) {
            closeBcf();
            await openSceneFile(state, files.filter(f => f !== jsonFile));   // (load() of the host page waits for it)
            return;
        }
        // Gaussian splats (.sog, .ply with splat properties): a splat scene is always the main model – one per scene
        // (further splats of the drop are ignored). Dropped onto loaded models ("add"): the scan becomes the main model
        // and the models are loaded again into it (prototype: their moves/material changes are not carried over);
        // models dropped onto a splat scene are added to it.
        const typed = await Promise.all(models.map(classifyModel));
        const splat = typed.find(m => m.type === 'splat');
        if (splat) {
            closeBcf();
            const keep = side !== 'replace' && ctx.rootGroup && !ctx.splatMesh ? [ctx.model, ...extraModels.map(x => x.source)].filter(Boolean) : [];
            const putBack = keepSceneInfo();
            ctx.missingModels = []; ctx.missingHdri = null; ctx.openedScene = null; ctx.sceneChunks = [];
            if (typed.filter(m => m.type === 'splat').length > 1) flashStatus(t('status.splatsAlone'), 6000);
            openModel(splat, { onDeclined: putBack });
            [...keep, ...typed.filter(m => m.type !== 'splat')].forEach(m => addModel(m));
            return;
        }
        models.splice(0, models.length, ...typed);
        const putBack = keepSceneInfo();
        if (side === 'replace' || !ctx.rootGroup) { ctx.missingModels = []; ctx.missingHdri = null; ctx.openedScene = null; ctx.sceneChunks = []; }
        // left half "replace": everything loaded is removed, the first new model becomes the main model;
        // otherwise (right half, or nothing loaded) every model is added next to the existing ones
        if (ctx.rootGroup && side === 'replace') {
            closeBcf();
            openModel(models[0], { onDeclined: putBack });
            models.slice(1).forEach(m => addModel(m));
            return;
        }
        models.forEach(m => addModel(m));
    }

    return {
        modelFromFiles, exportMaterialX, exportSceneLibrary, libraryAction, openFiles, importMaterialFiles, openLibraryFiles,
        assignLibraryByName, buildSceneLibrary,
    };
}
