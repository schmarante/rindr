// CAD files on their way into the scene: content of drawings and solids as STEP (cad/, sat/), tessellation, the quality of
// single parts, letting go of a large file afterwards. The kernel itself: step-importer.js (notes/step-import.md).

import { TESS_PRESETS, ImportLimitError } from '../step-shared.js';
import { t } from '../i18n.js';
import { stepModule, loadStepImporter } from '../importers.js';
import { memoryBudget } from '../memory-budget.js';
import { IMPORT } from '../config.js';
import { debugLog } from '../log.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createCadLoading(ctx) {
    const {
        settings, nodeQuality, showProgress, imports, CAD_EXTENSIONS, extOf, SAT_EXTENSIONS, satNotice, IGES_EXTENSIONS,
        choiceDialog, displayName, importLimits, pathTracing, renderer, scene, camera, extraModels, ground, tessellated,
        hideProgress, runLoad, invalidatePathTracing, makeGeometry, uvMapper, finishProgress, updateHighlight,
        updatePathTracingScene, showProperties, showLimitError, showError,
    } = ctx;

    function solidQualities(plan, quality = settings.meshQuality) {
        const out = plan.solids.map(() => quality);
        const seen = plan.solids.map(() => false);
        for (const inst of plan.instances) {
            const q = nodeQuality(plan.nodes, inst.node) || quality;
            if (!seen[inst.solid] || TESS_PRESETS[q].rel < TESS_PRESETS[out[inst.solid]].rel) out[inst.solid] = q;
            seen[inst.solid] = true;
        }
        return out;
    }

    // Release large STEP files after import (content on the main thread + index/file in the workers):
    // saves the full file size. Re-tessellation reads it again (dropped file from disk, otherwise
    // again from the URL) and rebuilds the index (~2 s for 400 MB).
    const RELEASE_STEP_BYTES = 64 * 1024 * 1024;
    async function ensureStepContent() {
        if (ctx.model.content) return;
        showProgress(t('status.loadingFile'));
        ctx.model.content = await readCadContent(ctx.model, imports.signal);
    }
    // STEP text of a CAD model: a STEP file as read; IGES converted to STEP in a worker first (iges/, loaded on demand); a
    // drawing (cad/): the STEP text of its bodies (empty without) – its lines, fills, texts and 3D surfaces go to
    // source.extras, the space it shows (model space or a layout, asked when it has layouts) to source.cadSpace
    async function readCadContent(source, signal) {
        const step = stepModule ?? await loadStepImporter();
        const bytes = source.file ? await step.readStepFile(source.file, signal) : await step.fetchStepFile(source.url, signal);
        if (CAD_EXTENSIONS.includes(extOf(source.name))) {
            source.size ??= bytes.byteLength;   // the drawing's size (scene states) – its STEP text may be empty
            const { convertCad } = await import('../cad/cad-import.js');
            const res = await convertCad(bytes, { name: source.name, format: extOf(source.name), space: source.cadSpace ?? null, signal, onStatus: showProgress,
                chooseSpace: spaces => chooseCadSpace(spaces, source.name), limits: cadLimits() });
            source.cadSpace = res.space;
            source.extras = res.extras;
            return res.content;
        }
        if (SAT_EXTENSIONS.includes(extOf(source.name))) {
            source.size ??= bytes.byteLength;
            const { convertSat } = await import('../sat/sat-import.js');
            const res = await convertSat(bytes, { name: source.name, onStatus: showProgress, signal });
            satNotice(res.stats, source.name);
            return res.bytes;
        }
        if (!IGES_EXTENSIONS.includes(extOf(source.name))) return bytes;
        const { convertIges } = await import('../iges/iges-import.js');
        return convertIges(bytes, { name: source.name, onStatus: showProgress, signal });
    }

    // a drawing with layouts: model space or which layout (model.cadSpace keeps the choice – re-reading, scene states)
    function chooseCadSpace(spaces, name) {
        const list = spaces.slice(0, 12);
        return choiceDialog({
            icon: 'info', title: t('import.cad.choose.title'), message: t('import.cad.choose.message', { name: displayName(name), count: spaces.length - 1 }), list: true,
            buttons: [...list.map((s, i) => ({ label: s.name ?? t('import.cad.modelSpace'), value: s.id, kind: i ? 'secondary' : 'primary' })),
                { label: t('dialog.cancel'), value: null, kind: 'cancel', cancel: true }],
        });
    }
    // how much of a drawing this device holds: line segments (~120 B with GPU copy), glyphs (~160 B), 3D triangles
    const cadLimits = () => ({ maxSegments: Math.max(1e6, Math.floor(memoryBudget() * 0.3 / 120)), maxGlyphs: Math.max(2e5, Math.floor(memoryBudget() * 0.08 / 160)),
        maxTriangles: importLimits().limit });
    // the STEP part of a model – a drawing without bodies has none (its extras are all there is)
    async function tessellateCad(content, quality, onStatus, options) {
        if (!content?.byteLength) return { geometries: [], meshes: [], nodes: [], stats: {}, quality, estimates: {} };
        return (stepModule ?? await loadStepImporter()).tessellateStep(content, quality, onStatus, options);
    }
    // a drawing's extras (cad/drawing-build.js) into the import result: nodes by key onto those of its STEP part (new ones
    // appended), its 3D surfaces as meshes (BVHs built here); lines, fills and texts follow once the groups exist
    async function mergeCadExtras(result, extras) {
        const byKey = new Map();
        result.nodes.forEach((n, i) => { if (n.key) byKey.set(n.key, i); });
        // layers without bodies: beside those with (below the STEP part's root, named like the drawing)
        const roots = result.nodes.flatMap((n, i) => (n.parent < 0 ? [i] : []));
        const parent = roots.length === 1 ? roots[0] : -1;
        const map = extras.nodes.map(n => {
            let i = byKey.get(n.key);
            if (i === undefined) { i = result.nodes.length; result.nodes.push({ name: n.name, parent, key: n.key }); }
            return i;
        });
        if (extras.geometries.length && pathTracing.supported) await (stepModule ?? await loadStepImporter()).buildGeometryBVHs(extras.geometries, showProgress);
        const g0 = result.geometries.length;
        result.geometries.push(...extras.geometries);
        extras.meshes.forEach((m, k) => result.meshes.push({ ...m, geometry: m.geometry + g0, node: map[m.node], instance: -1, countId: `cad${k}` }));
        if (extras.lights?.length) result.lights = [...(result.lights || []), ...extras.lights];   // scene lights (addImportedLights)
        result.cad = { extras, map };
    }
    // lines, fills and texts of a drawing into the groups of their nodes; counted as parts (Scene Graph rows)
    async function addCadAnnotations(cad, groups, root, partCounts) {
        const module = await import('../cad/annotations.js');
        ctx.annotationPass ??= new module.AnnotationPass(renderer, scene, camera, { roots: () => [ctx.rootGroup, ...extraModels.map(x => x.root)], hide: () => [ground.mesh] });
        const objects = module.createAnnotations(cad.extras, n => groups[cad.map[n]] || root);
        for (const o of objects) { const n = groups.indexOf(o.parent); if (n >= 0) partCounts[n] = (partCounts[n] || 0) + 1; }
        return objects;
    }
    async function releaseLargeStep() {
        if (ctx.model?.type !== 'step' || !ctx.model.content || ctx.model.content.byteLength < RELEASE_STEP_BYTES) return;
        if (!ctx.model.file && !ctx.model.url) return;   // cannot be read again
        ctx.model.content = null;
        stepModule?.releaseStepFile();
    }

    // Re-tessellate only solids with a changed level; meshes keep material, placement and selection
    async function retessellateParts() {
        const plan = ctx.currentPlan;
        if (ctx.model?.type !== 'step' || !plan || !ctx.rootGroup) return;
        const target = solidQualities(plan);
        const changed = new Set(target.flatMap((q, si) => (q !== tessellated.solids[si] ? [si] : [])));
        if (!changed.size) return;
        try {
            await ensureStepContent();
            showProgress(t('status.tessellatingParts'));
            const result = await tessellateCad(ctx.model.content, settings.meshQuality, showProgress, {
                bvh: pathTracing.supported, instancing: IMPORT.instancing, solidQualities: () => target, onlySolids: () => changed,
                limits: { auto: false, ...importLimits() },
            });
            // same meshes (instance + face colour) expected – otherwise re-tessellate completely
            const byKey = new Map(ctx.currentMeshes.map(m => [m.userData.key, m]));
            const oldKeys = ctx.currentMeshes.filter(m => !m.userData.dupOf && changed.has(plan.instances[m.userData.instance]?.solid)).map(m => m.userData.key);
            if (oldKeys.length !== result.meshes.length || result.meshes.some(m => !byKey.has(m.key))) {
                debugLog('[STEP] part quality: face groups changed – re-tessellating completely');
                hideProgress();
                runLoad('reload');
                return;
            }
            invalidatePathTracing();
            const geometries = [];
            const old = new Set();
            const swapped = [];
            for (const m of result.meshes) {
                const mesh = byKey.get(m.key);
                old.add(mesh.geometry);
                // own UV mapping: its import geometry goes too, the new one is the base from now on
                if (mesh.userData.uvBase) old.add(mesh.userData.uvBase);
                delete mesh.userData.uvBase;
                mesh.geometry = geometries[m.geometry] ??= makeGeometry(result.geometries[m.geometry]);
                mesh.matrix.fromArray(m.matrix);   // instancing: alignment to the shared geometry may change
                mesh.updateMatrixWorld();
                swapped.push(mesh);
            }
            // instances (duplicate.js): take their source's new import geometry
            const swappedSet = new Set(swapped);
            for (const mesh of ctx.currentMeshes) {
                const src = mesh.userData.dupOf;
                if (!src || !swappedSet.has(src)) continue;
                old.add(mesh.geometry);
                if (mesh.userData.uvBase) old.add(mesh.userData.uvBase);
                delete mesh.userData.uvBase;
                mesh.geometry = src.geometry;
                swapped.push(mesh);
            }
            // instancing: unchanged solids may still use an old geometry of a changed one
            for (const mesh of ctx.currentMeshes) { old.delete(mesh.geometry); old.delete(mesh.userData.uvBase); }
            old.forEach(g => { g.boundsTree = null; g.dispose(); });
            uvMapper.rebased(swapped);
            changed.forEach(si => { tessellated.solids[si] = target[si]; });
            tessellated.parts = { ...settings.partQuality };
            await releaseLargeStep();
            finishProgress();
            updateHighlight();
            updatePathTracingScene();
        } catch (err) {
            hideProgress();
            if (err.name === 'AbortError') return;   // new model dropped
            if (err instanceof ImportLimitError) {
                // too fine: back to the part levels the model actually has
                settings.partQuality = { ...tessellated.parts };
                showProperties();
                showLimitError(err, 'parts');
                return;
            }
            showError(err);
        }
    }

    return {
        ensureStepContent, tessellateCad, solidQualities, mergeCadExtras, addCadAnnotations, releaseLargeStep,
        retessellateParts, readCadContent,
    };
}
