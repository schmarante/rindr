// Scene files: opening one with its models, saving, the package with everything in it, the scene as GLB. What the state
// contains: scene-state.js (notes/scene-state.md).

import { sceneModels, captureState, SCENE_FORMAT, matchesModel, applyState } from '../scene-state.js';
import { t, getLocale } from '../i18n.js';
import { formatBytes } from '../memory-budget.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createSceneFiles(ctx) {
    const {
        hostAssetSource, CAD_EXTENSIONS, extOf, refreshSceneGraph, environment, baseName, sceneLights, cameraViews,
        rebuildPathTracing, runtimeModels, sameFile, extraModels, checkAssets, showProgress, resolveModelSource,
        classifyModel, hideProgress, sceneGraph, clearModel, openModel, addModel, imports, runLoad, loadBcf, saveBcf,
        showStatus, sceneStateContext, emit, flashStatus, showError, exportName, displayName, animations, camera, toUi,
        showNotice, ASSET_BASE, history, hideStatus, materialManager, hostAsset, openFiles, showDropHint,
    } = ctx;

    async function hostAssetUrl(name, kind) {
        const own = await hostAssetSource(name, kind);
        return !own ? null : own instanceof Blob ? URL.createObjectURL(own) : new URL(String(own), document.baseURI).href;
    }

    function withCadSpace(src, info) {
        if (!src || !CAD_EXTENSIONS.includes(extOf(src.name))) return src;
        const space = info?.space || 'model';
        return src.cadSpace === space ? src : { ...src, cadSpace: space, content: null, extras: null };
    }

    // what belongs to the opened scene besides its models – put back when the user declines the model that would replace it
    function keepSceneInfo() {
        const kept = { missingModels: ctx.missingModels, missingHdri: ctx.missingHdri, openedScene: ctx.openedScene, sceneChunks: ctx.sceneChunks, mainSceneIndex: ctx.mainSceneIndex, studioScene: ctx.studioScene, filePool: ctx.filePool };
        return () => {
            ({ missingModels: ctx.missingModels, missingHdri: ctx.missingHdri, openedScene: ctx.openedScene, sceneChunks: ctx.sceneChunks, mainSceneIndex: ctx.mainSceneIndex, studioScene: ctx.studioScene, filePool: ctx.filePool } = kept);
            refreshSceneGraph();
            ctx.assetsWindow.render();
        };
    }
    // → false: declined by the user, the scene before stays
    async function openSceneFileNow(state, files = [], { reload = false } = {}) {
        const putBack = keepSceneInfo();
        ctx.filePool = [...ctx.filePool, ...files];
        // the scene's HDRI where the host page keeps it (or handed in with the scene, e.g. in a package)
        const hdri = state?.environment?.hdri;
        if (hdri && !environment.hdriUrls[hdri] && !environment.customName(hdri)) {
            const given = files.find(f => baseName(f.path) === hdri.toLowerCase());
            const url = given ? URL.createObjectURL(given.file) : await hostAssetUrl(hdri, 'hdri');
            if (url) environment.hdriUrls[hdri] = url;
        }
        const chunks = sceneModels(state);
        ctx.studioScene = !chunks.length;
        if (!chunks.length) {
            await restoreScene(state, { force: true });
            // lamps and cameras of the file the studio came from belong to the studio now (lamps fixed: they stay where
            // they stand); the next model's file does not take them along
            for (const l of sceneLights()) if (l.userData.rindr?.fixed) l.userData.rindr.studio = true;
            for (const v of cameraViews) delete v.fromFile;
            rebuildPathTracing();
            return;
        }
        // exactly these models are loaded already: only apply the state
        const loaded = runtimeModels();
        if (!reload && loaded.length === chunks.length && loaded.every((rm, i) => sameFile(rm.file, chunks[i].file))) {
            ctx.mainSceneIndex = 0;
            extraModels.forEach((x, i) => { x.sceneIndex = i + 1; });
            ctx.missingModels = [];
            await restoreScene(state, { force: true });
            checkAssets(state);
            return;
        }
        showProgress(t('status.restoringScene'));
        ctx.sceneChunks = chunks;
        const sources = await Promise.all(chunks.map(c => resolveModelSource(c.file || {}, ctx.filePool).then(classifyModel).then(src => withCadSpace(src, c.file))));
        ctx.missingModels = chunks.map((chunk, sceneIndex) => ({ sceneIndex, name: chunk.file?.name || '?', chunk })).filter((m, i) => !sources[i]);
        const first = sources.findIndex(Boolean);
        if (first < 0) {
            // no model file found: nothing can be loaded – show what is missing
            hideProgress();
            sceneGraph.select(null);
            clearModel();
            ctx.model = null;
            ctx.primaryContent = null;
            // take over everything else of the scene anyway (materials, HDRI + its options, lights, camera, path
            // tracing, lens …): a later relink captures the state again – it would otherwise save the defaults
            // (previously only the materials, the HDRI choice etc. were lost)
            await restoreScene(state, { force: true });
            refreshSceneGraph();
            checkAssets(state);
            return;
        }
        ctx.mainSceneIndex = first;
        let declined = false;
        openModel(sources[first], { onDeclined: () => { declined = true; putBack(); } });
        sources.forEach((src, i) => { if (src && i !== first) addModel(src, { sceneIndex: i, placement: chunks[i].placement }); });
        const own = imports.opened;
        await runLoad(null);
        if (declined) { hideProgress(); return false; }
        if (imports.opened !== own) return;   // replaced by another model or scene meanwhile: this state is not for it
        await restoreScene(state, { force: true });
        refreshSceneGraph();
        checkAssets(state);
    }

    // BIM context: an IFC model is loaded or BCF issues are open → saving writes a .bcfzip
    const bimActive = () => [ctx.rootGroup, ...extraModels.map(x => x.root)].some(r => r?.userData.bim) || !!ctx.bcfPanel?.doc?.topics.length;

    async function saveScene({ event = true } = {}) {
        // BIM (IFC loaded or issues open): one .bcfzip with the issues and the scene
        if (bimActive()) {
            const { format } = await loadBcf();
            try { await saveBcf(ctx.bcfPanel.doc ?? { version: '2.1', project: null, topics: [], name: null }, format); } catch (err) { if (err?.name !== 'AbortError') console.error(err); }
            return;
        }
        // without any model: a studio (environment, lights, cameras, picture) – saved if it has something of its own
        const studio = (!ctx.model || !ctx.rootGroup) && !ctx.missingModels.length;
        if (studio && !cameraViews.length && !sceneLights().some(l => l.userData.rindr?.fixed) && !environment.hdri) { showStatus(t('status.loadModelFirst')); return; }
        const state = captureState(sceneStateContext);
        const json = JSON.stringify(state, null, 1);
        const firstName = state.models[0]?.file?.name || ctx.model?.name || (studio ? 'studio' : 'scene');
        const suggested = ctx.sceneFileName || firstName.replace(/\.[^.]+$/, '') + '.scene.json';
        // the host page keeps the scene itself (PIM – notes/player.md stage 4): 'rindr-save' cancelled = taken over, no file
        if (event && !emit('save', { scene: state, json, name: suggested, package: () => scenePackage(state, suggested) }, { cancelable: true })) return;
        if (window.showSaveFilePicker) {
            let handle;
            try {
                handle = await window.showSaveFilePicker({
                    suggestedName: suggested,
                    types: [{ description: t('viewer.sceneFileType'), accept: { 'application/json': ['.json'] } }],
                });
            } catch (err) {
                if (err.name === 'AbortError') return;   // dialog cancelled
                console.warn('[Scene] save dialog not available, downloading instead:', err);
            }
            if (handle) {
                try {
                    const writable = await handle.createWritable();
                    await writable.write(json);
                    await writable.close();
                    ctx.sceneFileName = handle.name;
                    flashStatus(t('status.sceneSaved', { name: handle.name }), 3000);
                } catch (err) {
                    showError(err, { title: t('status.sceneSaveErrorTitle') });
                }
                return;
            }
        }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        a.download = suggested;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    // GLB export (glb-export.js – notes/mesh-import.md "GLB export"): the visible models with their materials as one glTF
    // binary, in metres; the code is loaded with the first export. → { file: File, warnings }
    async function buildGlb({ camera: withCamera = false } = {}) {
        const models = runtimeModels();
        if (!models.length) throw Object.assign(new Error(t('status.loadModelFirst')), { code: 'no-model' });
        const { exportGlb } = await import('../glb-export.js');
        const name = exportName();
        const { file, warnings } = await exportGlb({
            models: models.map(rm => ({ root: rm.root, name: displayName(rm.file?.name) || rm.root.name, volumes: ctx.gridVolumes.volumesOf(rm.root).length, splats: rm.main && !!ctx.splatMesh,
                animated: !!animations.find(a => a.owner === (rm.main ? 'main' : rm.id))?.anim.clips?.length })),
            camera: withCamera ? camera : null,
        });
        return { file: new File([file], `${name}.glb`, { type: 'model/gltf-binary' }), warnings };
    }
    // the toolbar's export: 'rindr-export' (cancelled = the host page takes the file), otherwise a download; what glTF could
    // not hold as a notice
    let glbBusy = false;
    async function exportGlbFile() {
        if (!ctx.rootGroup && !extraModels.length) { showStatus(t('status.loadModelFirst')); return; }
        if (imports.loading) { flashStatus(t('status.busyLoading')); return; }
        if (glbBusy) return;
        glbBusy = true;
        showStatus(t('status.exportingGlb'));
        try {
            const { file, warnings } = await buildGlb();
            if (emit('export', { file, name: file.name, format: 'glb', warnings }, { cancelable: true })) toUi.download(file);
            const size = file.size >= 2 ** 20 ? formatBytes(file.size, getLocale()) : `${Math.max(1, Math.round(file.size / 1024)).toLocaleString(getLocale())} KB`;
            flashStatus(t('status.glbExported', { name: file.name, size }), 3000);
            if (warnings.length) showNotice({ id: 'glb-export', icon: 'info', title: t('glb.warnings.title'), message: glbWarningText(warnings), timeout: 20000 });
        } catch (err) {
            showError(err, { title: t('glb.errorTitle') });
        } finally {
            glbBusy = false;
        }
    }
    // the warnings as lines: what – which materials/parts (a few names)
    function glbWarningText(warnings) {
        return warnings.map(w => {
            const names = w.names?.length ? `: ${w.names.slice(0, 4).join(', ')}${w.names.length > 4 ? ` (+${w.names.length - 4})` : ''}` : '';
            return `• ${t(`glb.warnings.${w.code}`)}${names}`;
        }).join('\n');
    }

    // The scene with its files in one zip (stage 4 – the host page's 'rindr-save' / getPackage(), load({ package })): the scene
    // JSON, every model's file (with the files handed in with it; a .gltf fetched by URL: its buffers and images) and the
    // HDRI when it is a file
    async function scenePackage(state = captureState(sceneStateContext), name = null) {
        const files = await sceneFileBlobs(state);
        const sceneName = name || `${(state.models[0]?.file?.name || 'scene').replace(/\.[^.]+$/, '')}.scene.json`;
        const entries = [{ name: sceneName, data: new TextEncoder().encode(JSON.stringify(state, null, 1)) }];
        for (const [path, blob] of files) entries.push({ name: path, data: new Uint8Array(await blob.arrayBuffer()) });
        const { zipStore } = await import('../zip.js');
        return new Blob([zipStore(entries)], { type: 'application/zip' });
    }
    // every file the scene needs, by path: each model's file (with the files handed in with it; one loaded from an
    // address fetched – a .gltf with its buffers and images) and the HDRI when it is a file
    async function sceneFileBlobs(state, signal = undefined) {
        const fetchBlob = async url => { const res = await fetch(url, { signal }); if (!res.ok) throw new Error(`${url.split('/').pop()}: HTTP ${res.status}`); return res.blob(); };
        const files = new Map();
        const add = (path, blob) => { if (blob && !files.has(path)) files.set(path, blob); };
        for (const rm of runtimeModels()) {
            const src = rm.source || {};
            if (src.shapes) continue;   // in the scene itself
            const main = src.file ?? src.main ?? (src.content != null ? new Blob([src.content]) : null) ?? (src.url ? await fetchBlob(src.url) : null);
            add(src.name, main);
            for (const f of src.files || []) add(f.path, f.file);
            if (main && src.url && !src.main && /\.gltf$/i.test(src.name)) {
                const json = JSON.parse(await main.text());
                for (const uri of [...(json.buffers || []), ...(json.images || [])].map(x => x.uri).filter(u => u && !u.startsWith('data:'))) {
                    add(decodeURIComponent(uri), await fetchBlob(new URL(uri, src.url).href));
                }
            }
        }
        const hdri = state.environment?.hdri;
        if (hdri && !environment.customName(hdri)) add(hdri, await fetchBlob(environment.hdriUrls[hdri] || `${ASSET_BASE}hdr/${encodeURIComponent(hdri)}`).catch(() => null));
        return files;
    }
    // a package (scenePackage) → the scene and its files
    async function unpackScene(blob) {
        const { readZip } = await import('../splat/splat-formats.js');
        const entries = readZip(await blob.arrayBuffer(), { paths: true });
        let state = null;
        const files = [];
        for (const [path, read] of entries) {
            const data = await read();
            if (!state && /\.json$/i.test(path)) {
                try { const json = JSON.parse(new TextDecoder().decode(data)); if (json?.format === SCENE_FORMAT) { state = json; continue; } } catch { /* another JSON file */ }
            }
            files.push({ path, file: new File([data], path.split('/').pop()) });
        }
        if (!state) throw new Error('No RINDR scene in the package');
        return { state, files };
    }

    async function restoreScene(state, { force = false } = {}) {
        try {
            if (imports.loading) await imports.done;
            if (!force && (!matchesModel(state, ctx.model) || !ctx.rootGroup)) {
                ctx.pendingState = state;
                showStatus(t('status.sceneBelongsTo', { name: state.model?.name }));
                return;
            }
            showProgress(t('status.restoringScene'));
            const warnings = await applyState(sceneStateContext, state);
            history.clear();   // scene completely replaced
            hideProgress();
            if (warnings.length) { console.warn('[Scene]', warnings); showStatus(warnings.join(' · ')); }
            else hideStatus();
        } catch (err) {
            hideProgress();
            showError(err, { title: t('status.sceneErrorTitle') });
        }
    }

    // JSON file (scene or materials) from drop/file picker
    async function openJsonFile(file) {
        let json;
        try { json = JSON.parse(await file.text()); }
        catch { showStatus(t('status.invalidJson', { name: file.name })); return null; }
        if (json?.format === SCENE_FORMAT) { ctx.sceneFileName = file.name; return json; }   // suggestion for "save as"
        if (json?.format === 'step-viewer-materials') {
            const entries = materialManager.fromJSON(json);
            if (entries[0]) toUi.openMaterial(entries[0].def.id, 'scene');
            return null;
        }
        showStatus(t('status.notSceneOrMaterials', { name: file.name }));
        return null;
    }

    // a scene file from a URL with its models next to it (same folder, the file names the scene names) – the sample
    // scene and <rindr-player scene="…">
    // models: their names when known beforehand (fetched alongside the scene file)
    async function openSceneUrl(url, { models = null, loadingText = t('status.loadingScene'), errorTitle = t('status.sceneErrorTitle') } = {}) {
        showProgress(loadingText);
        try {
            const get = async href => {
                // always ask the server whether the file changed (304 if not): without a Cache-Control header the browser
                // takes a file from its cache for days, even on a reload
                const res = await fetch(href, { cache: 'no-cache' });
                if (!res.ok) throw new Error(`${decodeURIComponent(new URL(href).pathname.split('/').pop())}: HTTP ${res.status}`);
                return res.blob();
            };
            const jsonName = decodeURIComponent(new URL(url).pathname.split('/').pop()) || 'scene.json';
            const modelFile = async name => ({ path: name, file: (await hostAsset(name, 'model')) ?? new File([await get(new URL(name, url).href)], name) });
            const [json, known] = await Promise.all([get(url), models ? Promise.all(models.map(modelFile)) : null]);
            let modelFiles = known;
            if (!modelFiles) {
                const state = JSON.parse(await json.text());
                // (a model described in the scene itself needs no file)
                const chunks = sceneModels(state).map(m => m.file).filter(f => f?.name && !f.shapes);
                const names = [...new Set(chunks.map(f => f.name))];
                modelFiles = await Promise.all(names.map(modelFile));
            }
            const files = [{ path: jsonName, file: new File([json], jsonName, { type: 'application/json' }) }, ...modelFiles];
            await openFiles(files, { side: 'add' });
        } catch (err) {
            hideProgress();
            showError(err, { title: errorTitle });
            showDropHint();
        }
    }

    return {
        openSceneFileNow, openJsonFile, saveScene, exportGlbFile, restoreScene, openSceneUrl, keepSceneInfo, unpackScene,
        scenePackage, buildGlb, sceneFileBlobs,
    };
}
