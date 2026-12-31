// A model described by base geometry (shape-mesh.js) inside a scene file: models[].file.shapes = { tolerance, nodes } – a tree
// of { name, nodes } and { name, shape }. The scene file needs no model file next to it (notes/scene-state.md "Shapes").

import * as THREE from 'three/webgpu';
import { buildShape } from './shape-mesh.js';

const TOLERANCE = 0.02;   // mm

/** → THREE.Group `name` in mm, Y up. */
export function buildShapes({ tolerance, nodes }, name, material) {
    const allowed = Number.isFinite(tolerance) ? Math.min(Math.max(tolerance, 0.002), 1) : TOLERANCE;
    const add = (parent, list) => {
        for (const node of list || []) {
            let object;
            if (node.shape) {
                const { P, N, U, I } = buildShape(node.shape, allowed), geometry = new THREE.BufferGeometry();
                geometry.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(P), 3));
                geometry.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(N), 3));
                geometry.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(U), 2));
                geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(I), 1));
                object = new THREE.Mesh(geometry, material);
            } else object = add(new THREE.Group(), node.nodes);
            object.name = node.name || '';
            parent.add(object);
        }
        return parent;
    };
    const root = add(new THREE.Group(), nodes);
    root.name = name;
    return root;
}
