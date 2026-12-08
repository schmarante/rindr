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
// - soap film (soap.js, soap-pt.js): the film thickness of a hit on a soap material (ptVolume 5) from the swirl noise –
//   getSurfaceRecord wrapped (world position and normal; mean film, swirl and cell size in the stand-in's thin-film
//   range and sheen roughness), the interference is the library's thin film; kernel feature 'soap'
// - traced Gaussian splats (gaussian-pt.js): the box marking them (ptVolume 6) is fully transparent to every ray test
//   while they are traced – getHitOpacity wrapped; camera, path and shadow rays pass it (the Gaussians are marched along
//   every stretch); kernel feature 'gaussians'
// - glowing meshes: the library samples them (its light tree of emissive triangles) – getEmissiveLuminance from the
//   stand-in, nothing for the matte ground, RINDR's special materials and cloud meshes
// - meshes of the raster view only are hidden in the path tracer: cloud meshes (their volume is traced), splats,
//   helper meshes with userData.ptHidden (wool fibre shells, fading grass) – their object record's visible word set to 0
//   after the library wrote it (hook on PathtracerBVHComputeData.writeMaterialData, no source patch)
import { GLTFShadingModel } from 'three-gpu-pathtracer/src/webgpu/shadingModels/GLTFShadingModel.js';
import { materialMediumStruct, hitRecordStruct } from 'three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js';
import { getMaterialExtinctionFn } from 'three-gpu-pathtracer/src/webgpu/nodes/medium.wgsl.js';
import { contextProxy, contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { getSurfaceRecordFunc, getHitOpacityFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js';
import { PathtracerBVHComputeData } from 'three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js';
import { ptStandIn } from './pt-stand-in.js';
import { kernelFeatures } from './kernel-features.js';
import { rindrFeature, rindrFeatureName } from './kernel-feature-tag.js';
import { SOAP_PT } from './materials/soap-pt.js';
import { GAUSS_PT } from './splat/gaussian-pt.js';
import { edgeBase } from './materials/edges.js';
import { ported } from './pt-ported.js';
import { emits } from './emitters.js';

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
        // fully transparent: the splats' box while the Gaussians are traced (else the box of the grid medium)
        this.fns.getHitOpacity = wgslTagFn/* wgsl */`
            fn rindrGetHitOpacity( materialIndex: u32, objectAlpha: f32, indices: vec3u, attributesOffset: u32, barycoord: vec3f, side: f32 ) -> f32 {

                ${ rindrFeature('gaussians')/* wgsl */`
                if ( ${ materials }[ materialIndex ].fogVolume == 6 && ${ GAUSS_PT.on } > 0.5 ) {

                    return 0.0;

                }
                ` }
                return ${ getHitOpacityFunc }( materialIndex, objectAlpha, indices, attributesOffset, barycoord, side );

            }
        `;
        // the library's surface record (built as GLTFShadingModel.updateFunctions does – its members are proxies that
        // resolve to whatever is assigned, so the assigned one cannot be wrapped), then RINDR's changes to it
        const surfaceRecord = getSurfaceRecordFunc({
            materialStruct: this.structs.material,
            surfaceRecordStruct: this.structs.surfaceRecord,
            attributesStruct: contextProxy('bvhData.structs.attributes'),
            getVertex: contextProxyFn('bvhData.fns.getVertex'),
            objectsStorage: contextProxy('bvhData.storage.objects'),
            sampleTexel: this.fns.sampleTexel,
            getTextureSize: this.fns.getTextureSize,
            getUvFromChannel: contextProxyFn('bvhData.fns.getUvFromChannel'),
            getColor: contextProxyFn('bvhData.fns.getColor'),
        });
        this.fns.getSurfaceRecord = wgslTagFn/* wgsl */`
            fn rindrGetSurfaceRecord(
                material: ${ this.structs.material },
                objectColor: vec4f,
                vertexData: ${ contextProxy('bvhData.structs.attributes') },
                hit: ${ hitRecordStruct },
                view: vec3f,
                blurRoughness: f32,
            ) -> ${ this.structs.surfaceRecord } {

                var surf = ${ surfaceRecord }( material, objectColor, vertexData, hit, view, blurRoughness );
                ${ rindrFeature('soap')/* wgsl */`
                // soap film: thickness (nm) from the swirl noise in world space
                if ( material.fogVolume == 5 ) {

                    surf.iridescenceThickness = ${ SOAP_PT.thickness }( vertexData.position.xyz, vertexData.normal.xyz, material.iridescenceThicknessMinimum, material.sheenRoughness, max( material.iridescenceThicknessMaximum, 1e-9 ) );

                }
                ` }
                return surf;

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

    // glowing meshes light the scene through the library's light tree of emissive triangles: the stand-in's emission,
    // none for the matte ground, RINDR's special materials (marble's glow is its own, volumes …) and cloud meshes
    // (emitters.js – the caustics' photon sources follow the same rule)
    getEmissiveLuminance(material) {
        const m = ptStandIn(material);
        return m && emits(m) ? super.getEmissiveLuminance(m) : 0;
    }
}
