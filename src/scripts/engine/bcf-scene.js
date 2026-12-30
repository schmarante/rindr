// BCF issues in the scene: viewpoints in IFC world coordinates taken from and applied to camera, section plane, visibility
// and selection; opening and saving .bcfzip (notes/bim.md). The window: bcf/bcf-panel.js.

import { t } from '../i18n.js';
import * as THREE from 'three/webgpu';
import { viewAngle } from '../fisheye.js';
import { captureState } from '../scene-state.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createBcfScene(ctx) {
    const {
        loadBcf, confirmDialog, updateBcfTool, flashStatus, openSceneFile, showError, runtimeModels, resolveModelSource,
        classifyModel, imports, openModel, addModel, refreshSceneGraph, checkAssets, extraModels, ifcReference, modelBox,
        slicer, camera, rollFromUp, flyToView, sceneGraph, shownInScene, controls, isModelEntry, exportFrame,
        sceneStateContext,
    } = ctx;

    async function openBcfFile(file, files = []) {
        try {
            const { format, panel } = await loadBcf();
            if (panel.dirty && !(await confirmDialog({ title: t('bcf.replaceTitle'), message: t('bcf.replaceMessage'), confirmLabel: t('bcf.replaceConfirm'), danger: true }))) return true;
            const doc = await format.readBcf(await file.arrayBuffer());
            doc.name = file.name;
            const scene = doc.scene ? JSON.parse(doc.scene) : null;
            delete doc.scene;
            panel.setDocument(doc);
            updateBcfTool();
            flashStatus(t('status.bcfLoaded', { count: doc.topics.length, name: file.name }), 4000);
            if (scene) {
                ctx.sceneFileName = file.name;
                await openSceneFile(scene, files);
                return true;
            }
            const names = [...new Map(doc.topics.flatMap(x => x.header || []).filter(f => f.filename).map(f => [f.filename.toLowerCase(), f])).values()];
            if (!names.length) return false;
            await addBcfModels(names, files);
            return true;
        } catch (err) {
            showError(err);
            return true;
        }
    }

    // IFC files named in the topic headers that are not loaded yet: load (dropped along / server) or list as missing.
    // Added to what is loaded – a BCF never removes models.
    async function addBcfModels(files, pool) {
        ctx.filePool = [...ctx.filePool, ...pool];
        const loaded = runtimeModels();
        const loadedNames = new Set([...loaded.map(m => m.file.name.toLowerCase()), ...ctx.missingModels.map(m => m.name.toLowerCase())]);
        const loadedProjects = new Set(loaded.map(m => m.root.userData.bim?.project?.guid).filter(Boolean));
        const wanted = files.filter(f => !loadedNames.has(f.filename.split(/[\\/]/).pop().toLowerCase()) && !(f.ifcProject && loadedProjects.has(f.ifcProject)));
        let index = loaded.length + ctx.missingModels.length;
        for (const f of wanted) {
            const name = f.filename.split(/[\\/]/).pop();
            const src = await resolveModelSource({ name }, ctx.filePool).then(classifyModel);
            if (src && !ctx.rootGroup && !imports.loading) openModel(src);
            else if (src) addModel(src, { sceneIndex: index });
            else ctx.missingModels.push({ sceneIndex: index, name, chunk: { file: { name, type: 'mesh' }, placement: null, count: 1, transforms: {}, hidden: [], deleted: [], assignments: {} } });
            index++;
        }
        refreshSceneGraph();
        if (ctx.missingModels.length) checkAssets(ctx.openedScene);
    }

    const ifcToWorld = (ref, p, direction = false) => {
        const v = new THREE.Vector3(p[0], p[2], -p[1]);
        ref.root.updateWorldMatrix(true, false);
        if (direction) return v.transformDirection(ref.root.matrixWorld);
        return ref.root.localToWorld(v.add(new THREE.Vector3(...ref.origin)).multiplyScalar(1000));
    };
    const worldToIfc = (ref, v, direction = false) => {
        ref.root.updateWorldMatrix(true, false);
        const q = direction ? v.clone().transformDirection(ref.root.matrixWorld.clone().invert())
            : ref.root.worldToLocal(v.clone()).multiplyScalar(0.001).sub(new THREE.Vector3(...ref.origin));
        return [q.x, -q.z, q.y].map(x => +x.toFixed(6));
    };
    // IFC elements of all loaded IFC models by GlobalId (element groups – not storeys or class groups)
    function ifcElements() {
        const map = new Map();
        for (const root of [ctx.rootGroup, ...extraModels.map(x => x.root)]) {
            root?.traverse(o => { const ifc = o.userData.ifc; if (ifc?.guid && !ifc.spatial && !ifc.group) map.set(ifc.guid, o); });
        }
        return map;
    }

    function applyBcfViewpoint(vp, topic) {
        const ref = ifcReference();
        if (vp.camera && ref) {
            const c = vp.camera;
            const position = ifcToWorld(ref, c.position);
            const direction = ifcToWorld(ref, c.direction, true).normalize();
            const box = modelBox(slicer.group);
            const center = box.isEmpty() ? position.clone().addScaledVector(direction, 10000) : box.getCenter(new THREE.Vector3());
            let fov = Math.min(Math.max(c.fov ?? 60, 10), 100), eye = position, target;
            if (c.type === 'orthogonal') {
                // no orthographic camera: perspective with a narrow angle at a distance showing the same height
                fov = 30;
                target = position.clone().addScaledVector(direction, Math.max(direction.dot(center.clone().sub(position)), 0));
                eye = target.clone().addScaledVector(direction, -(c.scale * 1000) / (2 * Math.tan(THREE.MathUtils.degToRad(fov / 2))));
            } else {
                target = position.clone().addScaledVector(direction, Math.max(direction.dot(center.clone().sub(position)), 2000));
            }
            camera.near = Math.min(camera.near, 10);
            camera.updateProjectionMatrix();
            const roll = c.up ? rollFromUp(direction, ifcToWorld(ref, c.up, true)) : 0;
            flyToView({ position: eye.toArray(), target: target.toArray(), fov, roll: Math.abs(roll) < 0.05 ? 0 : roll });
        }
        // visibility: BCF default + exceptions for the IFC elements; selection
        const elements = ifcElements();
        if (!elements.size) return;
        const exceptions = new Set(vp.visibility.exceptions);
        const show = [], hide = [];
        for (const [guid, group] of elements) {
            const want = vp.visibility.defaultVisible !== exceptions.has(guid);
            const entry = sceneGraph.entryForObject(group);
            if (!entry || entry.object !== group) continue;
            if (want && !shownInScene(group)) show.push(entry);
            else if (!want && group.visible) hide.push(entry);
        }
        if (show.length) sceneGraph.setVisible(show, true);
        if (hide.length) sceneGraph.setVisible(hide, false);
        const selected = vp.selection.map(g => elements.get(g)).filter(Boolean);
        if (selected.length) sceneGraph.selectObjects(selected, topic.title || t('bcf.untitled'));
        else sceneGraph.select(null);
        const referenced = new Set([...vp.selection, ...vp.visibility.exceptions]);
        const missing = [...referenced].filter(g => !elements.has(g)).length;
        if (missing && missing === referenced.size) flashStatus(t('status.bcfNoElements', { count: missing }), 5000);
    }

    async function captureBcfViewpoint(uuid) {
        const ref = ifcReference();
        const direction = controls.target.clone().sub(camera.position).normalize();
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
        const cameraInfo = ref ? {
            type: 'perspective', position: worldToIfc(ref, camera.position), direction: worldToIfc(ref, direction, true),
            up: worldToIfc(ref, up, true), fov: Math.min(Math.round(viewAngle(camera) * 100) / 100, 100),
        } : null;
        // selected IFC elements (also all elements inside a selected storey/class group) and hidden ones
        const elements = ifcElements();
        const guidOf = new Map([...elements].map(([g, o]) => [o, g]));
        const selected = new Set();
        const sel = ctx.selection?.kind === 'selection' ? ctx.selection.object.members : ctx.selection && isModelEntry(ctx.selection) ? [ctx.selection.object] : [];
        for (const o of sel) o.traverse?.(c => { if (guidOf.has(c)) selected.add(guidOf.get(c)); });
        const hidden = [...elements].filter(([, o]) => !shownInScene(o)).map(([g]) => g);
        // snapshot without gizmo/highlight, at most 1600 px wide
        const frame = await exportFrame();
        const k = Math.min(1, 1600 / frame.width);
        const c = document.createElement('canvas');
        c.width = Math.round(frame.width * k); c.height = Math.round(frame.height * k);
        c.getContext('2d').drawImage(frame, 0, 0, c.width, c.height);
        const snapshot = await new Promise(resolve => c.toBlob(resolve, 'image/png'));
        return { guid: uuid(), index: null, camera: cameraInfo, selection: [...selected], visibility: { defaultVisible: true, exceptions: hidden }, coloring: [], clipping: [], snapshot };
    }

    async function saveBcf(doc, format) {
        // header: the loaded IFC files (project GlobalId + file name) for topics without one
        const files = [ctx.rootGroup, ...extraModels.map(x => x.root)].map(r => r?.userData.bim).filter(Boolean)
            .map(b => ({ ifcProject: b.project?.guid || '', ifcSpatial: '', filename: b.fileName, date: '', reference: '' }));
        for (const topic of doc.topics) if (!topic.header?.length) topic.header = files;
        if (!doc.project) {
            const p = [ctx.rootGroup, ...extraModels.map(x => x.root)].map(r => r?.userData.bim?.project).find(Boolean);
            doc.project = { id: format.uuid(), name: p?.name || ctx.model?.name || '' };
        }
        // the scene (materials, light, camera, models …) goes along – RINDR opens the .bcfzip like a scene file
        const scene = ctx.rootGroup || ctx.missingModels.length ? JSON.stringify(captureState(sceneStateContext), null, 1) : null;
        const blob = await format.writeBcf(doc, { scene });
        const suggested = doc.name || (ctx.sceneFileName && /\.bcfzip$/i.test(ctx.sceneFileName) ? ctx.sceneFileName : `${(ctx.model?.name || 'issues').replace(/\.[^.]+$/, '')}.bcfzip`);
        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({ suggestedName: suggested, types: [{ description: 'BCF', accept: { 'application/zip': ['.bcfzip'] } }] });
                const writable = await handle.createWritable();
                await writable.write(blob);
                await writable.close();
                ctx.bcfPanel.markSaved(handle.name);
                ctx.sceneFileName = handle.name;
                flashStatus(t('status.bcfSaved', { name: handle.name }), 3000);
                return;
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                console.warn('[BCF] save dialog not available, downloading instead:', err);
            }
        }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = suggested;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        ctx.bcfPanel.markSaved(suggested);
        ctx.sceneFileName = suggested;
    }

    return {
        openBcfFile, applyBcfViewpoint, captureBcfViewpoint, saveBcf,
    };
}
