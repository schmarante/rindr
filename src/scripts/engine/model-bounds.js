// The extent of a loaded model: without stray objects (outliers.js) and without what the file hides – both are hidden
// through the Scene Graph and can be shown again there. Camera, ground, shadows and section plane are sized by it.

import { lowestInstanced, localBox } from '../model-instances.js';
import * as THREE from 'three/webgpu';
import { t, getLocale } from '../i18n.js';
import { findOutliers, formatLength } from '../outliers.js';
import { groupsToHide } from '../hidden-groups.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createModelBounds(ctx) {
    const {
        camera, controls, cancelFlight, sceneGraph, showNotice, displayName, pathTracing, updateHighlight, loadRender,
    } = ctx;

    // Lowest y of all vertices (mesh.matrix = position in the model root), fallback if there are none
    function lowestPoint(meshes, fallback) {
        let min = Infinity;
        for (const mesh of meshes) {
            const p = mesh.geometry.getAttribute('position'), e = mesh.matrix.elements;
            if (!p) continue;
            if (mesh.isInstancedMesh) { min = Math.min(min, lowestInstanced(mesh, e)); continue; }   // all its copies
            const a = p.array;
            // fast path for plain float positions, otherwise getX/Y/Z (normalised/interleaved)
            if (!p.isInterleavedBufferAttribute && !p.normalized && a instanceof Float32Array) {
                for (let i = 0; i < a.length; i += 3) {
                    const y = e[1] * a[i] + e[5] * a[i + 1] + e[9] * a[i + 2] + e[13];
                    if (y < min) min = y;
                }
            } else {
                for (let i = 0; i < p.count; i++) {
                    const y = e[1] * p.getX(i) + e[5] * p.getY(i) + e[9] * p.getZ(i) + e[13];
                    if (y < min) min = y;
                }
            }
        }
        return Number.isFinite(min) ? min : fallback;
    }

    // Place the camera so that box (world) fits the view; animated, view direction is kept
    function fitCamera(box, { animate = true, direction = null } = {}) {
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        const radius = Math.max(size.length() / 2, 1e-6);
        const vFovHalf = THREE.MathUtils.degToRad(camera.fov / 2);
        const hFovHalf = Math.atan(Math.tan(vFovHalf) * camera.aspect);
        const dist = (radius / Math.tan(Math.min(vFovHalf, hFovHalf))) * 1.2;
        const dir = direction || camera.position.clone().sub(controls.target).normalize();
        const toPos = center.clone().addScaledVector(dir, dist);
        camera.near = dist * 0.001;
        camera.far = dist * 100;
        camera.updateProjectionMatrix();
        if (!animate) {
            cancelFlight();
            camera.position.copy(toPos);
            controls.target.copy(center);
            controls.update();
            return;
        }
        ctx.flight = {
            t0: performance.now(), duration: 350, quiet: true,
            fromPos: camera.position.clone(), fromTarget: controls.target.clone(), toPos, toTarget: center,
        };
    }

    // a drawing loaded: its layers that are off or frozen hidden (Scene Graph, like the file), a notice for what is not shown
    function cadLoaded(cad, prefix, name) {
        const { extras, map } = cad;
        const hide = extras.nodes.flatMap((n, i) => (n.hidden ? [`${prefix}n${map[i]}`] : []));
        if (hide.length) {
            sceneGraph.setHiddenModel([...sceneGraph.hiddenModel, ...hide]);
            updateTransformsAfterVisibility();
        }
        const c = extras.counts, skipped = [...Object.entries(extras.skipped || {}), ...Object.entries(c.solidStats?.skipped || {})];
        const what = [
            ...skipped.map(([type, n]) => `${n} × ${type}`),
            ...(c.solidStats?.wire ? [t('import.cad.solidsInViewports', { count: c.solidStats.wire })] : []),
            ...(c.xrefs ? [t('import.cad.xrefs', { count: c.xrefs })] : []),
            ...(c.denseHatches ? [t('import.cad.denseHatches', { count: c.denseHatches })] : []),
            ...(c.noFont ? [t('import.cad.noText', { count: c.noFont })] : []),
        ];
        if (c.truncated) showNotice({ id: 'cad-truncated', icon: 'warning', title: t('import.cad.truncated.title'), timeout: 15000, message: t('import.cad.truncated.message', { name: displayName(name) }) });
        if (what.length) showNotice({ id: 'cad-skipped', icon: 'info', title: t('import.cad.skipped.title'), timeout: 15000,
            message: t('import.cad.skipped.message', { name: displayName(name), what: what.join(', ') }) });
    }

    // Stray objects of a model (outliers.js: far outside or far larger than the model – helper geometry, export errors):
    // box of the others, and the stray meshes hidden through the Scene Graph (checkbox off, can be shown again).
    // skip: indices of meshes the file hides (MAX: hidden layer) – they count neither for the box nor for finding stray ones
    // (unless all are hidden); `skipped` = them when left out
    function boundsWithoutStray(meshes, skip = null) {
        const boxes = meshes.map(m => new THREE.Box3().copy(localBox(m)).applyMatrix4(m.matrix));
        const left = skip?.size && skip.size < meshes.length ? meshes.map((_, i) => i).filter(i => !skip.has(i)) : null;
        const found = findOutliers(left ? left.map(i => boxes[i]) : boxes).outliers;
        const stray = left ? new Set([...found].map(j => left[j])) : found;
        // marked for everything else sized on the model (explode centres, contact shadow, clipping – modelBox)
        meshes.forEach((m, i) => { if (stray.has(i)) m.userData.stray = true; else delete m.userData.stray; });
        const box = new THREE.Box3();
        boxes.forEach((b, i) => { if (!stray.has(i) && !(left && skip.has(i))) box.union(b); });
        const size = Math.max(0, ...[...stray].map(i => boxes[i].getSize(new THREE.Vector3()).length()));
        return { box, stray, size, skipped: left ? skip : null };
    }
    // indices of the import result's meshes that the file hides (MAX: objects on a hidden layer)
    const hiddenByFile = meshes => new Set(meshes.flatMap((m, i) => (m.hidden ? [i] : [])));
    // World box of the meshes below object without stray objects (Box3.setFromObject counts them, hidden or not)
    function modelBox(object) {
        const box = new THREE.Box3();
        object.updateMatrixWorld(true);
        object.traverse(c => {
            if (c.userData.volumeBox) box.union(new THREE.Box3().copy(c.userData.volumeBox).applyMatrix4(c.matrixWorld));   // grid volumes
            if (!c.isMesh || c.userData.stray) return;
            box.union(new THREE.Box3().copy(localBox(c)).applyMatrix4(c.matrixWorld));
        });
        return box;
    }
    // meshes hidden through the Scene Graph: nodes holding nothing but them as nodes (checkbox off, can be shown again),
    // the others on their own → { keys, single }
    function hideMeshes(set) {
        const { keys, single } = groupsToHide(sceneGraph.byKey, set);
        single.forEach(m => { m.visible = false; });
        sceneGraph.setHiddenModel([...sceneGraph.hiddenModel, ...keys]);
        updateTransformsAfterVisibility();
        return { keys, single };
    }
    // objects the file itself hides (MAX: hidden layer): hidden as in the file, shown again in the Scene Graph
    function hideFromFile(meshes, hidden) {
        hideMeshes(new Set([...hidden].map(i => meshes[i])));
    }
    function hideStray(meshes, stray, { name, size }) {
        // nodes holding nothing but stray meshes: hidden as nodes; other stray meshes on their own
        const { keys, single } = hideMeshes(new Set([...stray].map(i => meshes[i])));
        showNotice({
            id: 'stray', icon: 'info', title: t('outliers.title', { count: stray.size }),
            message: t('outliers.message', { name: displayName(name), size: formatLength(size, getLocale()) }),
            actions: [{ label: t('outliers.show'), onClick: () => {
                sceneGraph.setHiddenModel([...sceneGraph.hiddenModel].filter(k => !keys.includes(k)));
                single.forEach(m => { m.visible = true; });
                updateTransformsAfterVisibility();
            } }],
        });
    }
    const updateTransformsAfterVisibility = () => { pathTracing.updateTransforms(); updateHighlight(); loadRender.dirty = true; };

    const DEFAULT_VIEW = new THREE.Vector3(1, 0.6, 1).normalize();
    // first view of a new model: the default direction – in a studio scene the active camera's (null = the camera's own)
    const firstViewDirection = () => (ctx.studioScene ? null : DEFAULT_VIEW);

    const TOP_VIEW = new THREE.Vector3(0, 1, 1e-3).normalize();   // a flat drawing (front at the bottom)

    return {
        modelBox, boundsWithoutStray, fitCamera, firstViewDirection, hiddenByFile, lowestPoint, TOP_VIEW, hideFromFile,
        hideStray, cadLoaded, DEFAULT_VIEW,
    };
}
