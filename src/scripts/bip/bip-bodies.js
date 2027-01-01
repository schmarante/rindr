// What a scanned .bip places where: nodes for the Scene Graph, bodies (geometry to build) and their placements.
// CAD parts come as one object per NURBS surface – thousands of siblings with one name and one material. They become one
// body (one geometry, one node, one mesh): otherwise every part is a list of its faces, none of them closed.
import { Matrix4 } from 'three';
import { trianglesOf } from './bip-parse.js';

const HIDDEN = 0x4000;   // flag of a node: hidden with everything below; on a model set: the set is switched off
/** Nodes the file does not show. Model sets are alternatives in the same place: saved with all of them off, the first
 *  that holds something to show is on. Never everything: a file with every object hidden is shown whole.
 *  → { hidden: boolean[], sets: number of model sets, shown: names of those that are on } */
export function hiddenNodes({ nodes }) {
    const isSet = n => n.set && n.parent < 0, isObject = n => n.fields.instance != null, off = [], setOf = [];
    nodes.forEach((n, i) => {
        off[i] = !isSet(n) && (!!(n.fields.flags & HIDDEN) || (n.parent >= 0 && off[n.parent]));
        setOf[i] = n.parent < 0 ? i : setOf[n.parent];
    });
    const showing = new Set(setOf.filter((_, i) => isObject(nodes[i]) && !off[i]));
    const sets = nodes.map((_, i) => i).filter(i => isSet(nodes[i]));
    let on = sets.filter(i => !(nodes[i].fields.flags & HIDDEN));
    if (!on.length && sets.length) on = [sets.find(i => showing.has(i)) ?? sets[0]];
    const inactive = i => isSet(nodes[setOf[i]]) && !on.includes(setOf[i]);
    const any = nodes.some((n, i) => isObject(n) && !off[i] && !inactive(i));
    return { hidden: nodes.map((_, i) => inactive(i) || (any && off[i])), sets: sets.length, shown: on.map(i => nodes[i].name) };
}

const transformOf = node => node.fields.transform ?? node.fields.local?.transform ?? null;

/** → { nodes: [{ name, parent }], bodies: [{ meshes, triangles, size }], placed: [{ body, node, name, material, world, hidden }], sets, shown }
 *  (world: Matrix4 in file units, size: bytes in the file, triangles: NURBS → 0) */
export function planBodies(scene, name = '') {
    const byId = new Map(scene.meshes.map(m => [m.id, m]));
    const nodes = [{ name, parent: -1 }], bodies = [], placed = [];
    const worlds = [new Matrix4()], rowOf = [];   // per node of ours / node of the file → ours
    const bodyOf = new Map();    // ids of its meshes → body
    const siblings = new Map();  // parent | name | material → { node, meshes } of a part in surfaces
    const open = [], { hidden, sets, shown } = hiddenNodes(scene);
    scene.nodes.forEach((source, i) => {
        const { instance, material } = source.fields, transform = transformOf(source);
        const parent = source.parent < 0 ? 0 : rowOf[source.parent];
        const mesh = instance == null ? null : byId.get(instance);
        const surface = mesh && mesh.nurbsSurfaces && !mesh.geometry && !transform;
        const key = surface && JSON.stringify([parent, source.name, material, hidden[i]]);
        if (surface && siblings.has(key)) {
            const part = siblings.get(key);
            part.meshes.push(mesh);
            rowOf[i] = part.node;
            return;
        }
        if (transform && (transform.length !== 16 || !transform.every(Number.isFinite))) throw new Error('Invalid .bip transform');
        const node = rowOf[i] = nodes.length;
        nodes.push({ name: source.name, parent });
        worlds.push(transform ? new Matrix4().fromArray(transform).premultiply(worlds[parent]) : worlds[parent]);
        if (!mesh) return;
        const part = { node, name: source.name, material, meshes: [mesh], hidden: hidden[i] };
        if (surface) siblings.set(key, part);
        open.push(part);
    });
    for (const { node, name: label, material, meshes, hidden: off } of open) {
        const key = meshes.map(m => m.id).join();
        if (!bodyOf.has(key)) {
            bodyOf.set(key, bodies.length);
            bodies.push({ meshes, triangles: meshes.reduce((n, m) => n + trianglesOf(m), 0), size: meshes.reduce((n, m) => n + sizeOf(m), 0) });
        }
        placed.push({ body: bodyOf.get(key), node, name: label, material, world: worlds[node], hidden: off });
    }
    return { nodes, bodies, placed, sets, shown };
}

const sizeOf = ({ geometry, nurbsSurfaces }) => [geometry, ...(nurbsSurfaces ?? [])].reduce((n, fields) => n + Object.values(fields ?? {}).reduce((s, f) => s + (f?.size ?? 0), 0), 0);
