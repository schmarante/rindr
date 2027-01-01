// Some paints contain measured coefficients but no RGB colour. If the file
// includes a preview of the saved view, estimate their display colour there.
// The estimate includes illumination. Use only visible samples on that material.
import * as THREE from 'three/webgpu';

async function pixels(bytes) {
    if (!bytes || bytes.length < 24 || !globalThis.createImageBitmap || !globalThis.OffscreenCanvas) return null;
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (header.getUint32(0) !== 0x89504e47 || header.getUint32(16) > 1024 || header.getUint32(20) > 1024) return null;
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    } finally { bitmap.close(); }
}

// (every sample is a ray against all triangles)
export const PREVIEW_LIMITS = { triangles: 100_000, meshes: 500 };

export async function estimatePaints(root, preview) {
    const camera = root.children.find(c => c.isPerspectiveCamera && c.name === 'last_active');
    if (!camera) return;
    const meshes = [], paints = new Map();
    let triangles = 0;
    root.traverseVisible(o => {
        if (!o.isMesh) return;
        meshes.push(o);
        triangles += o.geometry.index.count / 3;
        if (o.material.userData.estimatePaint) paints.set(o.material, []);
    });
    if (!paints.size || triangles > PREVIEW_LIMITS.triangles || meshes.length > PREVIEW_LIMITS.meshes) return;
    const image = await pixels(preview).catch(() => null);
    if (!image) return;
    const { width, height, data } = image;
    const p = new THREE.Vector3(), v = new THREE.Vector3(), ray = new THREE.Raycaster();
    let budget = Math.min(800, Math.floor(12_000_000 / triangles));
    const perMesh = Math.min(48, Math.floor(budget / meshes.filter(m => paints.has(m.material)).length));
    for (const mesh of meshes) {
        const samples = paints.get(mesh.material);
        if (!samples) continue;
        const { index, attributes } = mesh.geometry;
        const step = Math.max(1, Math.ceil(index.count / (3 * perMesh)));
        for (let i = 0; i < index.count && budget > 0; i += step * 3) {
            p.set(0, 0, 0);
            for (let j = 0; j < 3; j++) p.add(v.fromBufferAttribute(attributes.position, index.getX(i + j)));
            p.divideScalar(3).applyMatrix4(mesh.matrixWorld).project(camera);
            if (Math.abs(p.x) >= 1 || Math.abs(p.y) >= 1 || Math.abs(p.z) > 1) continue;
            const x = Math.floor((p.x + 1) * width / 2), y = Math.floor((1 - p.y) * height / 2);
            const offset = (y * width + x) * 4;
            if (data[offset + 3] < 240) continue;
            // Test the actual pixel centre. Another part may be in front of it.
            budget--;
            ray.setFromCamera({ x: (2 * x + 1) / width - 1, y: 1 - (2 * y + 1) / height }, camera);
            if (ray.intersectObjects(meshes, false)[0]?.object.material === mesh.material) samples.push(offset);
        }
    }
    for (const [material, samples] of paints) {
        if (samples.length < 3) continue;
        const rgb = [0, 1, 2].map(channel => {
            const values = samples.map(offset => data[offset + channel]).sort((a, b) => a - b);
            return values[Math.floor(values.length / 2)] / 255;
        });
        material.color.setRGB(...rgb, THREE.SRGBColorSpace);
        material.userData.previewColour = true;
    }
}
