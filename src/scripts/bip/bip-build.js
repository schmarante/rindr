// Parsed .bip → object tree for mesh-importer.js. Local coordinates stay in
// file units. The importer applies bipScale once to meshes and cameras alike.
import * as THREE from 'three/webgpu';

export const bipScale = scene => scene.unitMm;
const clamp = x => Math.max(0, Math.min(1, x));
const triple = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);

export function materialFactory(scene) {
    const shaders = new Map(scene.shaders.map(s => [s.id, s]));
    const definitions = new Map(scene.materials.map(m => [m.fields.id, m]));
    const cache = new Map();
    function surface(id, seen = new Set()) {
        const shader = shaders.get(id);
        if (!shader || seen.has(id)) return null;
        seen.add(id);
        const { type, fields } = shader;
        if (type === 'lux_composite') {
            // The final layer is the base. Projected labels need their own mapping.
            return surface(fields.shaders?.at(-1), seen);
        }
        if (type === 'lux_bumpmap' || type === 'lux_label') return surface(fields.shader, seen);
        if (type === 'edgeshader_disabled') return surface(fields.input, seen);
        return shader;
    }
    return id => {
        if (cache.has(id)) return cache.get(id);
        const def = definitions.get(id);
        const shader = surface(def?.fields.surface);
        const type = shader?.type ?? '', p = shader?.fields ?? {};
        const mat = new THREE.MeshPhysicalMaterial();
        mat.name = def?.name ?? '';
        const colour = [p.diffuse, p.color, p.texture_color].find(triple);
        mat.color.setRGB(...(colour ?? [0.5, 0.5, 0.5]).map(clamp));
        mat.roughness = clamp(p.roughness ?? (type === 'lux_diffuse' ? 1 : 0.3));
        const remap = shaders.get(p.links?.roughness)?.fields;
        if (Number.isFinite(remap?.output_from) && Number.isFinite(remap.output_to)) {
            mat.roughness = clamp((remap.output_from + remap.output_to) / 2);
        }
        mat.metalness = type.startsWith('lux_metal') ? 1 : 0;
        mat.opacity = clamp(p.alpha ?? 1);
        mat.transparent = mat.opacity < 1;
        if (Number.isFinite(p.ior)) mat.ior = Math.max(1, p.ior);
        if (type.includes('paint') || p.coated === true) {
            mat.clearcoat = 1;
            mat.clearcoatRoughness = mat.roughness;
            if (!colour) mat.userData.estimatePaint = true;
        }
        if (type.includes('glass') || type === 'lux_translucent') {
            mat.transmission = clamp(p.translucency ?? 1);
            mat.thickness = 1 / scene.unitMm;
            if (triple(p.transmission)) mat.attenuationColor.setRGB(...p.transmission.map(clamp));
            mat.attenuationDistance = 100 / scene.unitMm;
        }
        if (!colour || def?.fields.surface !== shader?.id || p.links || type === 'lux_translucent') {
            scene.warnings.push({ type: 'approximate-material', name: mat.name, shader: type });
        }
        cache.set(id, mat);
        return mat;
    };
}

function geometryOf(part) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
    g.setIndex(new THREE.BufferAttribute(part.index, 1));
    if (part.normals) g.setAttribute('normal', new THREE.BufferAttribute(part.normals, 3));
    if (part.uvs) g.setAttribute('uv', new THREE.BufferAttribute(part.uvs, 2));
    return g;
}

export function camerasOf(scene) {
    const cameras = [], aspect = scene.image?.width / scene.image?.height;
    for (const { name, fields: c } of scene.cameras) {
        if (!triple(c.position) || !triple(c.direction) || !triple(c.up) || !(c.fov > 0 && c.fov < 180)) continue;
        const ratio = aspect > 0 && Number.isFinite(aspect) ? aspect : 1;
        const camera = new THREE.PerspectiveCamera(360 / Math.PI * Math.atan(Math.tan(c.fov * Math.PI / 360) / ratio), ratio);
        camera.name = name;
        camera.position.fromArray(c.position);
        camera.up.fromArray(c.up).normalize();
        camera.lookAt(new THREE.Vector3().fromArray(c.direction).add(camera.position));
        cameras.push(camera);
    }
    return cameras;
}

export function buildBip(scene, name = '') {
    const root = new THREE.Group();
    root.name = name;
    const groups = [], geometries = new Map(), material = materialFactory(scene);
    const byId = new Map(scene.meshes.map(m => [m.id, m]));
    let count = 0;
    for (const node of scene.nodes) {
        const { instance, transform = node.fields.local?.transform } = node.fields;
        const group = new THREE.Group();
        group.name = node.name;
        if (transform) {
            if (transform.length !== 16 || !transform.every(Number.isFinite)) throw new Error('Invalid .bip transform');
            group.matrix.fromArray(transform);
            group.matrixAutoUpdate = false;   // keep shear and negative scales
            group.matrix.decompose(group.position, group.quaternion, group.scale);
        }
        (node.parent < 0 ? root : groups[node.parent]).add(group);
        groups.push(group);
        if (instance == null) continue;
        const source = byId.get(instance);
        if (!source?.parts.length) continue;
        for (const part of source.parts) {
            if (!geometries.has(part)) geometries.set(part, geometryOf(part));
            const mesh = new THREE.Mesh(geometries.get(part), material(node.fields.material));
            mesh.name = node.name;
            mesh.scale.setScalar(source.scale ?? 1);
            group.add(mesh);
            count++;
        }
    }
    if (!count) throw new Error('No usable geometry in .bip scene');
    for (const camera of camerasOf(scene)) root.add(camera);
    root.updateMatrixWorld(true);
    return root;
}
