// RINDR's shading model for three-gpu-pathtracer (0.0.29+: the library writes the materials and builds their functions
// through a shading model – pt.setShadingModel). Over the library's glTF model:
// - stand-ins (pt-stand-in.js – RindrMaterial in toon.js: subsurface look, glowing marble, wool, soap film, cloud volume …)
//   are what the material data and the library's kernel features are made of; objects keep their own material
//   (the indices stay the original's)
// - RINDR's kernel features (kernel-features.js – which of our patches' code the kernel needs) are collected on the way
// - `ptVolume` (2–6: our special materials) lands in the struct's fogVolume field as before; the library reads that field
//   only through getMaterialMedium – there only 1 counts as its fog volume
// - the library's path tracing of TSL node graphs is off for now: its own step of the update with an A/B comparison
//   (docs/pathtracer.md "Update auf three-gpu-pathtracer 0.0.30")
// - meshes of the raster view only are hidden in the path tracer: cloud meshes (their volume is traced), splats,
//   helper meshes with userData.ptHidden (wool fibre shells, fading grass) – their object record's visible word set to 0
//   after the library wrote it (hook on PathtracerBVHComputeData.writeMaterialData, no source patch)
import { GLTFShadingModel } from 'three-gpu-pathtracer/src/webgpu/shadingModels/GLTFShadingModel.js';
import { materialMediumStruct } from 'three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js';
import { getMaterialExtinctionFn } from 'three-gpu-pathtracer/src/webgpu/nodes/medium.wgsl.js';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { PathtracerBVHComputeData } from 'three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js';
import { ptStandIn } from './pt-stand-in.js';
import { kernelFeatures } from './kernel-features.js';
import { rindrFeatureName } from './kernel-feature-tag.js';
import { edgeBase } from './materials/edges.js';
import { ported } from './pt-ported.js';

// the struct's fogVolume field (an int, after "transparent"): word 65 of a material (GLTFShadingModel.writeMaterialsBuffer)
const FOG_VOLUME_WORD = 65;
// the object record's "visible" word (PathtracerBVHComputeData: RECORD_VISIBLE_WORD – not exported; check on every
// update that the library still writes it there); its spare words _alignment0 … 2 (37–39) are ours: 37 the block of the
// geometry's rounded edges (edges.js – the megakernel reads objectInfo._alignment0, rindr-edges)
const RECORD_VISIBLE_WORD = 32;
const RECORD_EDGE_WORD = 37;

const rasterOnly = o => !!(o?.material?.userData?.cloud || o?.userData?.ptHidden || o?.isSplat);
const writeMaterialData = PathtracerBVHComputeData.prototype.writeMaterialData;
PathtracerBVHComputeData.prototype.writeMaterialData = function (info, writeOffset, targetBuffer) {
    writeMaterialData.call(this, info, writeOffset, targetBuffer);
    // (the record of the path tracer's data: three-mesh-bvh's with the library's material fields appended)
    const words = new Uint32Array(targetBuffer), record = writeOffset * this.structs.objectRecord.getLength();
    if (rasterOnly(info.object)) words[record + RECORD_VISIBLE_WORD] = 0;
    if (ported('edges')) words[record + RECORD_EDGE_WORD] = edgeBase(info.object.geometry);
};

export class RindrShadingModel extends GLTFShadingModel {
    constructor(options) {
        super(options);
        this.materialGraphOutputs = [];   // the library's node graph tracing – off for now (see above)
    }

    updateFunctions() {
        super.updateFunctions();
        // as the library's, with only fogVolume 1 its fog – 2–6 are RINDR's special materials (ptVolume)
        const materials = contextProxy('shadingModel.storage.materials');
        this.fns.getMaterialMedium = wgslTagFn/* wgsl */`
            fn getMaterialMedium( materialIndex: u32 ) -> ${ materialMediumStruct } {

                let material = &${ materials }[ materialIndex ];
                var medium: ${ materialMediumStruct };
                medium.extinction = ${ getMaterialExtinctionFn }( material.attenuationColor, material.attenuationDistance );
                medium.fogVolume = material.fogVolume == 1;
                medium.multiscatterColor = material.multiscatterColor;
                medium.scatterStrength = material.scatterStrength;
                medium.scatterAnisotropy = material.scatterAnisotropy;
                medium.volume = medium.fogVolume || ( material.transmission > 0.0 && material.thinWall == 0 );
                return medium;

            }
        `;
    }

    // the scene's materials collected anew: RINDR's kernel features start over (the objects shown first – hidden ones,
    // e.g. the proxies of cloud slots, must not count)
    updateMaterials(root, renderer) {
        kernelFeatures.shown.clear();
        root.traverse(o => kernelFeatures.object(o));
        kernelFeatures.begin();
        return super.updateMaterials(root, renderer);
    }

    // the data of each material from its stand-in; our special materials' code (ptVolume) into the fogVolume word
    writeMaterialsBuffer(materials) {
        const standIns = materials.map(m => kernelFeatures.see(ptStandIn(m), m));
        const result = super.writeMaterialsBuffer(standIns);
        const length = this.structs.material.proxyNode.getLength();
        const data = result.materialData;
        standIns.forEach((m, i) => { if (m.ptVolume) data[i * length + FOG_VOLUME_WORD] = m.ptVolume; });
        return result;
    }

    // the library's features and RINDR's (RINDR_<NAME> – collected while the materials were written; rindrFeature in the
    // patches' code): a changed set rebuilds the kernels
    updateFeatures() {
        const before = this.features.getUsedFeatures().sort().join();
        super.updateFeatures();
        for (const name of kernelFeatures.current) this.features.setUsed(rindrFeatureName(name));
        return this.features.getUsedFeatures().sort().join() !== before;
    }

    // the library's features (clearcoat, transmission …) as the stand-in has them
    detectFeatures(material, features) {
        super.detectFeatures(ptStandIn(material), features);
    }
}
