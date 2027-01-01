// Where a scene's models, textures and HDRIs come from: finding them again (files handed in, server, already loaded),
// what is missing, linking other files instead (notes/scene-state.md, window: assets.js).

import { shapesSource, formerSampleSource } from '../shapes/shapes-source.js';
import { SPLAT_EXTENSIONS } from '../splat/splat-extensions.js';
import { MESH_EXTENSIONS } from '../mesh-formats.js';
import { isRemoteTexture } from '../remote-textures.js';
import { t } from '../i18n.js';
import { captureState } from '../scene-state.js';
import { textureMaxSide } from '../memory-budget.js';
import * as THREE from 'three/webgpu';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createRelink(ctx) {
    const {
        MAIN_EXTENSIONS, extOf, baseName, runtimeModels, sameFile, modelFromFiles, hostAsset, ASSET_BASE, rebuildPathTracing,
        environment, has, extraModels, showProgress, hideProgress, showNotice, runLoad, showStatus, flashStatus,
        sceneStateContext, openSceneFile, materialManager, refreshSceneGraph, pathTracing, showError, confirmDialog,
        sceneGraph, showDropHint,
    } = ctx;

    async function resolveModelSource(info, pool) {
        const extras = pool.filter(f => !MAIN_EXTENSIONS.includes(extOf(f.path)) || (extOf(info.name) === 'pbrt' && baseName(f.path) !== info.name.toLowerCase())
            || (extOf(info.name) === 'bip' && extOf(f.path) === 'fbx'));   // its source of geometry
        const loaded = runtimeModels().find(rm => sameFile(rm.file, info))?.source;
        if (loaded) return loaded.type === 'mesh' ? { ...loaded, files: [...(loaded.files || []), ...extras] } : loaded;
        // incomplete model (glTF without its .bin): the dropped file itself + the new files
        const incomplete = ctx.missingModels.find(m => m.source && m.name === info.name)?.source;
        if (incomplete) return { ...incomplete, files: [...(incomplete.files || []), ...extras], incomplete: true };
        if (info.shapes) return shapesSource(info.name, info.shapes);   // described in the scene file itself
        const match = pool.find(f => baseName(f.path) === info.name.toLowerCase());
        if (match) return modelFromFiles([match, ...extras]);
        const own = await hostAsset(info.name, 'model').catch(err => { console.warn(`[Player] ${err.message}`); return null; });
        if (own) return modelFromFiles([{ path: info.name, file: own }, ...extras]);
        const former = await formerSampleSource(info.name, ASSET_BASE).catch(() => null);
        if (former) return former;
        const url = `${ASSET_BASE}models/${encodeURIComponent(info.name)}`;
        try {
            const res = await fetch(url, { method: 'HEAD' });
            if (!res.ok) return null;
        } catch { return null; }
        return sourceForUrl(info.name, url, extras);
    }
    // model source of a file on the server by its extension (Gaussian splats: .sog, .ply – a .ply may still turn
    // out to be a mesh when loading)
    function sourceForUrl(name, url, files = []) {
        const ext = extOf(name);
        if (SPLAT_EXTENSIONS.includes(ext)) return { name, type: 'splat', url, main: null };
        return MESH_EXTENSIONS.includes(ext)
            ? { name, type: 'mesh', url, main: null, files, baseUrl: url }
            : { name, type: 'step', url, content: null };
    }

    // status of the HDRI and missing parts → asset window (opens by itself if something is missing)
    function checkAssets(state) {
        ctx.openedScene = state;
        rebuildPathTracing();
        const hdri = state?.environment?.hdri;
        ctx.missingHdri = hdri && !environment.hdris.includes(hdri) && !environment.customName(hdri) && !environment.hdriUrls[hdri] ? hdri : null;
        ctx.assetsWindow.render();
        // (a player that cannot open files – embedded without 'open' – leaves it to the host page: 'rindr-load' { missing })
        if (has('open') && assetRows().some(r => r.status === 'missing')) ctx.assetsWindow.show();
        ctx.updateAssetsTool();
    }

    // missing textures on another server (absolute https addresses in the model) – the asset window and the notice offer
    // to load them; only on that click (remote-textures.js), then relinked like dropped files
    function remoteTextureUrls() {
        const urls = new Set();
        for (const rm of runtimeModels()) {
            const textures = rm.main ? ctx.model?.missingTextures : extraModels.find(x => x.id === rm.id)?.missingTextures;
            for (const tex of textures || []) if (isRemoteTexture(tex)) urls.add(tex);
        }
        return [...urls];
    }
    let remoteLoading = false;
    // urls: all missing ones on other servers, or the one of a row in the asset window
    async function loadRemoteTextures(urls = remoteTextureUrls()) {
        if (remoteLoading || !urls.length) return;
        remoteLoading = true;
        ctx.remoteAbort = new AbortController();
        const progress = ({ done, total, current }) => {
            const label = current ? t('assets.remoteFile', { name: current, done, total }) : t('assets.remoteProgress', { done, total });
            ctx.assetsWindow.setRemoteBusy({ label, fraction: done / total });
            showProgress(t('assets.remoteProgress', { done, total }), done / total);
        };
        try {
            for (const url of urls) ctx.assetsWindow.setRemoteFile(url, { status: 'queued' });
            progress({ done: 0, total: urls.length, current: '' });
            const { downloadTextures } = await import('../remote-textures.js');
            const { files, failed, aborted } = await downloadTextures(urls, {
                signal: ctx.remoteAbort.signal, onProgress: progress, onFile: (url, state) => ctx.assetsWindow.setRemoteFile(url, state),
            });
            hideProgress();
            if (failed.length) showNotice({ id: 'remote-textures', icon: 'warning', title: t('assets.remoteFailedTitle', { count: failed.length }),
                message: failed.slice(0, 3).map(u => u.split('/').pop()).join(', ') + (failed.length > 3 ? ` (+${failed.length - 3})` : '') });
            // cancelled: the files finished so far are linked all the same (they are ticked)
            if (aborted) for (const url of urls) if (!files.some(f => f.url === url) && !failed.includes(url)) ctx.assetsWindow.setRemoteFile(url, { status: 'aborted' });
            if (files.length) {
                // the scene is reopened with the files (relinkFiles) – the bar stays until that is done (not cancellable)
                ctx.assetsWindow.setRemoteBusy({ label: t('assets.remoteLinking', { count: files.length }), fraction: 1, linking: true });
                await relinkFiles(files.map(({ path, file }) => ({ path, file })));
            }
        } finally {
            remoteLoading = false;
            ctx.remoteAbort = null;
            hideProgress();
            ctx.assetsWindow.setRemoteBusy(null);
            ctx.assetsWindow.clearRemoteFiles();
        }
    }

    function assetRows() {
        const rows = [];
        for (const rm of runtimeModels()) {
            rows.push({ kind: 'model', name: rm.file.name, status: 'ok' });
            const textures = rm.main ? ctx.model?.missingTextures : extraModels.find(x => x.id === rm.id)?.missingTextures;
            for (const tex of textures || []) rows.push({ kind: 'texture', name: tex.split(/[\\/]/).pop(), status: 'missing', detail: t('assets.textureOf', { model: rm.file.name }),
                url: isRemoteTexture(tex) ? tex : undefined });
        }
        for (const m of ctx.missingModels) {
            // incomplete (glTF without .bin): the model itself is there, its files are not
            rows.push({ kind: 'model', name: m.name, status: 'missing', detail: m.files ? t('assets.incomplete') : undefined });
            for (const f of m.files || []) rows.push({ kind: f.kind === 'image' ? 'texture' : 'file', name: f.uri.split(/[\\/]/).pop(), status: 'missing',
                detail: t(f.kind === 'image' ? 'assets.textureOf' : 'assets.bufferOf', { model: m.name }) });
        }
        if (environment.hdri) rows.push({ kind: 'hdri', name: environment.customName(environment.hdri) ?? environment.hdri, status: 'ok',
            detail: environment.customName(environment.hdri) ? t('hdriEditor.assetDetail') : undefined });
        if (ctx.missingHdri) rows.push({ kind: 'hdri', name: ctx.missingHdri, status: 'missing' });
        return rows;
    }
    // relink: HDRIs directly; models/textures → the scene is reopened with the files (state of everything kept).
    // Serialised: a second drop while the first relink is still loading waits for it (otherwise it captured a
    // half-loaded scene). Afterwards a short message: how many were linked, which dropped files match nothing.
    let relinkChain = Promise.resolve();
    function relinkFiles(files) {
        relinkChain = relinkChain.then(() => relinkNow(files)).catch(err => console.error(err));
        return relinkChain;
    }
    async function relinkNow(files) {
        await runLoad(null);
        const missingBefore = new Set(assetRows().filter(r => r.status === 'missing').map(r => r.name.toLowerCase()));
        const dropped = files.map(f => baseName(f.path));
        const unmatched = dropped.filter(n => !missingBefore.has(n));
        await relinkApply(files);
        const missingAfter = new Set(assetRows().filter(r => r.status === 'missing').map(r => r.name.toLowerCase()));
        const linked = [...missingBefore].filter(n => !missingAfter.has(n)).length;
        if (unmatched.length) showStatus(t('status.relinkUnmatched', { count: linked, files: unmatched.slice(0, 3).join(', ') + (unmatched.length > 3 ? ` (+${unmatched.length - 3})` : '') }));
        else flashStatus(t('status.relinked', { count: linked }), 4000);
        if (!missingAfter.size) ctx.assetsWindow.hide();   // everything linked: the window has done its job
    }
    async function relinkApply(files) {
        const hdrFile = files.find(f => /\.(hdr|exr)$/i.test(f.path) && (!ctx.missingHdri || baseName(f.path) === ctx.missingHdri.toLowerCase()));
        if (ctx.missingHdri && hdrFile) {
            await environment.selectFile(hdrFile.file, p => showProgress(t(p.decoding ? 'status.decodingHdri' : 'status.loadingHdri'), p.total ? p.loaded / p.total : undefined));
            hideProgress();
            ctx.missingHdri = null;
            ctx.assetsWindow.render();
            ctx.updateAssetsTool();
        }
        const others = files.filter(f => f !== hdrFile);
        if (!others.length) return;
        // only textures that import materials are still waiting for: into exactly those slots – no reopening
        if (await linkTexturesInPlace(others)) return;
        // models (missing ones and existing ones with missing textures): reopen the current scene
        const state = captureState(sceneStateContext);
        // nothing loaded yet (only placeholders, e.g. a .gltf without its .bin): the current camera belongs to
        // the empty scene – keep the camera fit of the load instead of restoring it (model was out of view)
        if (!runtimeModels().length && !ctx.openedScene) delete state.camera;
        // the loaded models stay the same files – reload anyway so missing textures/.bin get picked up
        await openSceneFile(state, others, { reload: true });
    }

    // Textures handed in for slots that import materials remember as missing (render.missing – USD so far): decoded
    // (scaled like the import, flipped while decoding – USD texture coordinates start bottom left) and set into exactly
    // those slots; the model is not reopened (it was: a single texture loaded from the net rebuilt the whole scene –
    // geometry, welding, every material). Only when every file belongs to such a slot and no model is missing; otherwise
    // the scene is reopened as before. Returns whether it handled the files.
    async function linkTexturesInPlace(files) {
        if (ctx.missingModels.length) return false;
        const slots = new Map();   // file name → [{ entry, key, info }]
        for (const entry of materialManager.list) {
            for (const [key, info] of Object.entries(entry.def.render?.missing || {})) {
                const name = baseName(info.url);
                if (!slots.has(name)) slots.set(name, []);
                slots.get(name).push({ entry, key, info });
            }
        }
        if (!files.every(f => slots.has(baseName(f.path)))) return false;
        // size: like the import – all textures of the import materials together
        const sources = new Set();
        for (const entry of materialManager.list) for (const tex of Object.values(entry.def.render?.maps || {})) sources.add(tex.source);
        const maxSide = textureMaxSide(sources.size + files.length);
        const perMaterial = new Map();   // entry → { maps, color }
        for (const { path, file } of files) {
            // one picture per orientation the slots need: USD and .fbx/MAX count texture rows from the bottom (flipped while
            // decoding, flipY false – previews turn it back), glTF from the top (info.flipY false: as it is)
            const bases = new Map();
            let full;
            try {
                full = await createImageBitmap(file, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
            } catch (err) {
                console.warn('[Relink] texture not readable:', path, err?.message || err);
                continue;
            }
            const s = Math.min(1, maxSide / Math.max(full.width, full.height));
            const resize = s < 1 ? { resizeWidth: Math.max(1, Math.round(full.width * s)), resizeHeight: Math.max(1, Math.round(full.height * s)), resizeQuality: 'high' } : {};
            const baseFor = async flip => {
                if (!bases.has(flip)) {
                    const base = new THREE.Texture(await createImageBitmap(full, { imageOrientation: flip ? 'flipY' : 'from-image', premultiplyAlpha: 'none', ...resize }));
                    base.name = path.split(/[\\/]/).pop();
                    base.flipY = false;
                    if (flip) base.userData.flippedImage = true;
                    bases.set(flip, base);
                }
                return bases.get(flip);
            };
            for (const { entry, key, info } of slots.get(baseName(path))) {
                const tex = (await baseFor(info.flipY !== false)).clone();   // shares the image; tiling and colour space per slot
                tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
                if (info.srgb) tex.colorSpace = THREE.SRGBColorSpace;
                if (info.repeat) tex.repeat.set(info.repeat[0], info.repeat[1]);
                if (info.offset) tex.offset.set(info.offset[0], info.offset[1]);
                if (info.rotation) tex.rotation = info.rotation * Math.PI / 180;
                tex.needsUpdate = true;
                const m = perMaterial.get(entry) || perMaterial.set(entry, { maps: {}, color: null }).get(entry);
                m.maps[key] = tex;
                if (key === 'map' && info.color) m.color = info.color;
            }
            full.close();
        }
        for (const [entry, { maps, color }] of perMaterial) materialManager.linkImportMaps(entry.def.id, maps, { color });
        // no longer missing; kept in the pool for a later reopening (relink, scene file)
        const linked = new Set(files.map(f => baseName(f.path)));
        const stillMissing = list => (list || []).filter(u => !linked.has(baseName(u)));
        if (ctx.model) ctx.model.missingTextures = stillMissing(ctx.model.missingTextures);
        for (const x of extraModels) { x.missingTextures = stillMissing(x.missingTextures); if (x.content) x.content.warn = x.missingTextures.length; }
        ctx.filePool = [...ctx.filePool, ...files];
        refreshSceneGraph();
        ctx.assetsWindow.render();
        ctx.updateAssetsTool();
        pathTracing.reset();
        return true;
    }

    // A new picture for an image from the file (dropped onto its node in the node editor): every slot of the material that
    // used the same picture gets it, with the old texture's settings (tiling, colour space, orientation – flipped while
    // decoding where the old one counted rows from the bottom); size like the import
    async function replaceImportImage(materialId, key, file) {
        const entry = materialManager.get(materialId);
        const old = entry?.def.render?.maps?.[key];
        if (!old) return;
        const flip = old.flipY || !!old.userData?.flippedImage;
        let bitmap;
        try {
            const full = await createImageBitmap(file, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
            const s = Math.min(1, textureMaxSide(Object.keys(entry.def.render.maps).length) / Math.max(full.width, full.height));
            bitmap = await createImageBitmap(full, { imageOrientation: flip ? 'flipY' : 'from-image', premultiplyAlpha: 'none',
                ...(s < 1 ? { resizeWidth: Math.max(1, Math.round(full.width * s)), resizeHeight: Math.max(1, Math.round(full.height * s)), resizeQuality: 'high' } : {}) });
            full.close();
        } catch (err) {
            showError(err, { title: t('nodeEditor.imageNotReadable', { name: file.name }) });
            return;
        }
        const source = new THREE.TextureSource(bitmap);
        const maps = {};
        for (const [k, tex] of Object.entries(entry.def.render.maps)) {
            if (tex.source !== old.source) continue;
            const next = tex.clone();
            next.source = source;
            next.name = file.name;
            next.flipY = false;
            next.userData.flippedImage = flip;
            next.needsUpdate = true;
            maps[k] = next;
        }
        materialManager.linkImportMaps(materialId, maps);
    }

    // remove a missing/incomplete model from the scene (placeholder only – nothing loaded to dispose)
    async function removeMissingModel(entry) {
        const m = ctx.missingModels[entry.index];
        if (!m) return;
        if (!await confirmDialog({ title: t('viewer.removeModelTitle', { count: 1 }), message: t('viewer.confirmRemoveMissing', { name: m.name }),
            confirmLabel: t('viewer.removeModelConfirm'), danger: true })) return;
        ctx.missingModels = ctx.missingModels.filter(x => x !== m);
        sceneGraph.select(null);
        refreshSceneGraph();
        ctx.assetsWindow.refresh();
        ctx.updateAssetsTool();
        if (!ctx.rootGroup && !ctx.missingModels.length) { ctx.assetsWindow.hide(); showDropHint(); }   // empty again
    }

    return {
        removeMissingModel, checkAssets, resolveModelSource, loadRemoteTextures, relinkFiles, replaceImportImage, assetRows,
        remoteTextureUrls, sourceForUrl,
    };
}
