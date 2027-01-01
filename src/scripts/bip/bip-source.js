// An assembly can refer to an original .fbx. Read only the local mesh buffers
// of that file. Placement, hierarchy and materials all belong to the .bip.
import { MissingFilesError } from '../mesh-formats.js';

const base = name => name.split(/[\\/]/).pop().toLowerCase();

async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function sourceMeshes(file) {
    const { isBinaryFbx, readTree, describeScene, buildGeometry } = await import('../fbx/fbx-parse.js');
    const buffer = await file.arrayBuffer();
    if (!isBinaryFbx(buffer)) throw new Error('Expected a binary .fbx source for this .bip');
    const source = describeScene(readTree(buffer));
    const byName = new Map(), built = new Map();
    for (const model of source.models) {
        if (!model.geometries.length) continue;
        const key = model.name.toLowerCase();
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(model);
    }
    return {
        unitMm: source.unitScaleFactor * 10,
        async parts(name) {
            const matches = byName.get(name.toLowerCase());
            if (!matches) return null;
            if (matches.length !== 1) throw new Error('Ambiguous .fbx object: ' + name);
            const model = matches[0], parts = [];
            for (const index of model.geometries) {
                const key = JSON.stringify([index, model.geometric]);
                if (!built.has(key)) built.set(key, await buildGeometry(buffer, source.geometryNodes[index], inflate, model.geometric));
                parts.push(...built.get(key));
            }
            return parts;
        },
    };
}

export async function resolveBipMeshes(scene, files = [], onProgress) {
    const names = new Set(scene.sourceFiles.filter(name => /\.fbx$/i.test(name)));
    const instances = new Map();
    for (const node of scene.nodes) {
        if (node.fields.instance == null) continue;
        let ancestor = node;
        while (ancestor && !ancestor.source) ancestor = scene.nodes[ancestor.parent];
        instances.set(node.fields.instance, ancestor?.source);
    }
    const pending = scene.meshes.filter(m => !m.parts.length && !m.nurbs && instances.has(m.id));
    if (!pending.length) return;
    const sources = new Map(), missing = new Set();
    for (const mesh of pending) {
        const name = instances.get(mesh.id) ?? (names.size === 1 ? [...names][0] : null);
        if (!names.has(name)) { scene.warnings.push({ type: 'no-source', name: mesh.name }); continue; }
        mesh.source = name;
        if (sources.has(name)) continue;
        const found = files.filter(f => base(f.path) === base(name));
        if (!found.length) missing.add(name);
        else if (found.length > 1) throw new Error('Ambiguous .fbx source: ' + name);
        else sources.set(name, found[0].file);
    }
    if (missing.size) throw new MissingFilesError([...missing].map(uri => ({ uri, kind: 'buffer' })));
    const readers = new Map();
    for (const [i, mesh] of pending.entries()) {
        if (!mesh.source) continue;
        if (!readers.has(mesh.source)) readers.set(mesh.source, await sourceMeshes(sources.get(mesh.source)));
        const source = readers.get(mesh.source);
        const parts = await source.parts(mesh.name);
        if (!parts?.length) throw new Error('Missing .fbx object: ' + mesh.name);
        mesh.parts = parts;
        mesh.scale = source.unitMm / scene.unitMm;
        const triangles = parts.reduce((sum, p) => sum + p.index.length / 3, 0);
        if (mesh.triangles !== triangles) scene.warnings.push({
            type: 'triangle-count', name: mesh.name, expected: mesh.triangles, actual: triangles,
        });
        onProgress?.((i + 1) / pending.length);
    }
}
