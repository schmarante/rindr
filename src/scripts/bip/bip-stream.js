// .bip on all workers (jobs: bip-jobs.js), like STL: one worker reads the structure and skips the geometry; then the nodes
// are known (onNodes), every worker reads and builds its bodies, finished ones go to the viewer at once (onSolid).
import * as THREE from 'three/webgpu';
import { MissingFilesError } from '../mesh-formats.js';
import { memoryBudget, MemoryGate } from '../memory-budget.js';
import { planBodies } from './bip-bodies.js';
import { camerasOf, materialFactory } from './bip-build.js';
import { estimatePaints, PREVIEW_LIMITS } from './bip-preview.js';

const BATCH = 4 << 20;             // small bodies together in one job up to this size in the file
const SURFACE_TRIANGLES = 250;     // a NURBS surface on average – estimate for the budget

const sizeOf = list => list.reduce((n, b) => n + b.size, 0);

/**
 * @param source { name, main: Blob, files: [{ path, file }] }
 * @param hooks { pool, bvh, status(step, fraction), materialId(material, mmPerUnit), checkSize?(triangles) → boolean, limit,
 *   onLarge?, largeAbove, onNodes?(nodes), onSolid?(meshes, geometries) }
 * @returns {Promise<{ nodes, geometries, meshes, cameras: THREE.Camera[], scale, skipped: string[], warnings,
 *   simplified: { from, to } | null, sets: { count, shown } | null }>} (triangles; shared geometry counts once)
 */
export async function importBip(source, { pool, bvh, status, materialId, checkSize, limit = Infinity, onLarge, largeAbove, onNodes, onSolid }) {
    const file = source.main, [first] = pool.workers;
    status('reading');
    const { scene } = await pool.request(first, { type: 'bip:scan', file });
    const scale = scene.unitMm, { nodes, bodies, placed, sets, shown } = planBodies(scene, source.name.replace(/\.[^.]+$/, ''));

    const toMm = new THREE.Matrix4().makeScale(scale, scale, scale), users = bodies.map(() => []);
    placed.forEach((p, i) => { p.index = i; users[p.body].push(p); });
    bodies.forEach((b, i) => { b.scale = scale * users[i][0].world.getMaxScaleOnAxis(); b.id = i; });

    // more than the device's budget: the meshes are simplified while they are read (STEP opens coarser then)
    // – first what is hidden, what is shown only if it does not fit alone
    const visible = b => users[b.id].some(p => !p.hidden);
    const inMeshes = bodies.reduce((n, b) => n + b.triangles, 0), inShown = bodies.reduce((n, b) => n + (visible(b) ? b.triangles : 0), 0), inSurfaces = bodies.reduce((n, b) => n + (b.triangles ? 0 : b.meshes.length * SURFACE_TRIANGLES), 0);
    const triangles = inMeshes + inSurfaces, room = Math.max(largeAbove - inSurfaces, largeAbove / 4);
    const large = largeAbove && triangles > largeAbove, hiddenRoom = Math.max(room - inShown, room / 4);
    const shareShown = large ? Math.min(1, (inShown < inMeshes ? room * 0.75 : room) / (inShown || 1)) : 1, shareHidden = large ? Math.min(1, hiddenRoom / (inMeshes - inShown || 1)) : 1;
    if (large) onLarge?.();

    // geometry the file only names: from its .fbx – first, a missing one is asked for before anything is built
    const readable = b => b.meshes.some(m => m.nurbsSurfaces || m.geometry?.vertices);
    const geometries = [], geometriesOf = bodies.map(() => null);
    const keep = (b, list, own = 1) => { geometriesOf[b.id] = list.map(g => ({ gi: geometries.push(g) - 1, own })); };
    const fromSource = async list => {
        if (!list.length) return;
        const meshes = list.map(b => ({ id: b.meshes[0].id, name: b.meshes[0].name, parts: [], triangles: b.triangles, mm: b.scale }));
        const r = await pool.request(first, { type: 'bip:source', bvh, files: (source.files ?? []).filter(f => /\.fbx$/i.test(f.path)),
            scene: { nodes: scene.nodes, meshes, sourceFiles: scene.sourceFiles, unitMm: scale, warnings: [] } });
        if (r.missing) throw new MissingFilesError(r.missing);
        scene.warnings.push(...r.warnings);
        r.meshes.forEach((m, i) => { if (m.parts.length) keep(list[i], m.parts, m.scale); });
    };
    await fromSource(bodies.filter(b => !readable(b)));

    onNodes?.(nodes);
    const material = materialFactory(scene), m = new THREE.Matrix4(), s = new THREE.Matrix4();
    const meshesOf = b => users[b.id].flatMap(p => (geometriesOf[b.id] ?? []).map(({ gi, own }, part) => {
        geometries[gi].name ??= p.name;
        m.multiplyMatrices(toMm, p.world).multiply(s.makeScale(own, own, own));
        return { geometry: gi, matrix: m.toArray(), materialId: p.id, name: p.name, node: p.node, instance: p.index, key: `${p.node}/${part}`, hidden: p.hidden };
    }));

    // colours estimated from the preview picture need the finished geometry (small scenes): those come at once at the end
    const colours = placed.some(p => material(p.material).userData.estimatePaint) && !!scene.preview
        && triangles <= PREVIEW_LIMITS.triangles && placed.length <= PREVIEW_LIMITS.meshes;
    const resolveMaterials = () => { for (const p of placed) p.id = materialId(material(p.material), scale * p.world.getMaxScaleOnAxis()); };
    if (!colours) resolveMaterials();
    const show = list => { if (!colours && onSolid) { const meshes = list.flatMap(meshesOf).filter(m => !m.hidden); if (meshes.length) onSolid(meshes, geometries); } };
    show(bodies.filter(b => geometriesOf[b.id]));

    // what is shown first; large bodies first (they decide how long it takes), small ones in batches in file order
    const jobs = [], small = [];
    for (const b of bodies.filter(b => !geometriesOf[b.id] && readable(b))) (b.size > BATCH ? jobs : small).push(b.size > BATCH ? [b] : b);
    small.sort((a, b) => visible(b) - visible(a));
    let size = Infinity;
    for (const b of small) { if (size + b.size > BATCH) { jobs.push([]); size = 0; } jobs.at(-1).push(b); size += b.size; }
    jobs.sort((a, b) => visible(b[0]) - visible(a[0]) || sizeOf(b) - sizeOf(a));
    // memory of a job: its lists, decoded, the geometry, its BVH – about three times the lists at once
    const gate = new MemoryGate(memoryBudget() * 0.6), failed = [], total = bodies.reduce((n, b) => n + b.size, 0) || 1;
    let next = 0, done = 0, stop = null, built = 0, asked = !checkSize;
    await Promise.all(pool.workers.map(async w => {
        while (next < jobs.length && !stop) {
            const list = jobs[next++], bytes = list.reduce((n, b) => n + b.size, 0) * 3 + (32 << 20);
            await gate.acquire(bytes);
            try {
                if (stop) return;
                const r = await pool.request(w, { type: 'bip:build', file, bvh, bodies: list.map(b => ({ scale: b.scale, share: visible(b) ? shareShown : shareHidden, meshes: b.meshes.map(({ geometry, nurbsSurfaces }) => ({ geometry, nurbsSurfaces })) })) });
                if (stop) return;
                r.bodies.forEach((parts, i) => { if (parts) keep(list[i], parts); else failed.push(list[i]); });
                built += r.bodies.reduce((n, parts) => n + (parts ?? []).reduce((k, g) => k + g.index.length / 3, 0), 0);
                done += list.reduce((n, b) => n + b.size, 0);
                status('building', done / total);
                show(list);
                // simplifying has its limits, too
                if (!asked && built > limit) { asked = true; if (!await checkSize(built)) throw new DOMException('Import cancelled', 'AbortError'); }
            } catch (err) { stop = err; throw err; } finally { gate.release(bytes); }
        }
    }));
    // not readable: the .fbx may have them, else they are named in a notice
    await fromSource(failed.filter(b => !b.meshes[0].nurbsSurfaces));
    show(failed.filter(b => geometriesOf[b.id]));
    for (const b of failed) if (b.meshes[0].nurbsSurfaces) scene.warnings.push({ type: 'no-source', name: b.meshes[0].name });

    const cameras = camerasOf(scene);
    if (colours) {
        const root = new THREE.Group();
        root.add(...cameras);
        for (const p of placed) for (const { gi, own } of geometriesOf[p.body] ?? []) {
            const g = new THREE.BufferGeometry();
            g.setAttribute('position', new THREE.BufferAttribute(geometries[gi].positions, 3));
            g.setIndex(new THREE.BufferAttribute(geometries[gi].index, 1));
            const mesh = new THREE.Mesh(g, material(p.material));
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(p.world).multiply(s.makeScale(own, own, own));
            root.add(mesh);
        }
        root.updateMatrixWorld(true);
        await estimatePaints(root, scene.preview);
        resolveMaterials();
        if (onSolid) { const meshes = bodies.flatMap(meshesOf).filter(m => !m.hidden); if (meshes.length) onSolid(meshes, geometries); }
    } else for (const c of cameras) c.updateMatrixWorld(true);
    const meshes = bodies.flatMap(meshesOf);
    const skipped = [...new Set(scene.warnings.filter(w => w.type === 'no-source').map(w => w.name))];
    return { nodes, geometries, meshes, cameras, scale, skipped, warnings: scene.warnings, simplified: shareShown < 1 || shareHidden < 1 ? { from: triangles, to: built } : null, sets: shown.length < sets ? { count: sets, shown: shown.join(', ') } : null };
}
