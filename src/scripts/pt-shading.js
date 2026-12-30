// RINDR's shading model for three-gpu-pathtracer (0.0.29+: the library writes the materials and builds their functions
// through a shading model – pt.setShadingModel). Over the library's glTF model:
// - stand-ins (pt-stand-in.js – RindrMaterial in toon.js: subsurface look, glowing marble, wool, soap film, cloud volume …)
//   are what the material data and the library's kernel features are made of; objects keep their own material
//   (the indices stay the original's)
// - RINDR's kernel features (kernel-features.js – which of our patches' code the kernel needs) are collected on the way
// - `ptVolume` (2–6: our special materials) lands in the struct's fogVolume field as before; the library reads that field
//   only through getMaterialMedium – there only 1 counts as its fog volume
// - node graphs: the library would trace every node material property it knows (colorNode …) – it sees only the nodes
//   RINDR hands over (graphSource: userData.ptGraph, pt-graphs.js – off by default, the graphs are baked into maps); the
//   raster nodes of RINDR's special materials (wool sheen, soap film, marble glow) stay out; its graph index of a
//   stand-in is the original's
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
// - OpenPBR beyond the library's glTF model (rindr-openpbr, notes/material-format.md): RINDR's material struct is the
//   library's with our fields appended (coat colour / IOR / darkening / anisotropy, the OpenPBR maps without a slot
//   there, the medium tint) – the library's buffer re-spaced in writeMaterialsBuffer; the surface record's extra fields
//   (structs.wgsl.js patch) set in the getSurfaceRecord wrapper; the metal edge after OpenPBR's F82-tint as the model's
//   conductorFresnel; the BSDF changes themselves are source patches of GLTFShadingModel (astro.config.mjs)
// - transmission colour / depth maps (OpenPBR transmission_color / _depth per pixel): the library's media take their
//   extinction per material (getMaterialMedium) – the value at the point a path last hit such a material from the
//   front (where it enters) stands in for the material's constants until the next such hit (one slot per invocation,
//   private variables; shadow rays crossing the material use it too, so entry and exit of the medium bookkeeping match)
// - texture filtering by ray cones (texture-lod.js, pt-texture-lod.js): RINDR's atlas with the mip tiles and its
//   sampleTexel; the cone of the path and the footprint of the hit set before the surface is read, cleared after (every
//   other read – shadow rays, alpha tests, emissive triangles – at full resolution)
// - wool (wool.js, wool-pt.js; rindr-wool): the BVH bounds of wool geometries hold the fibres (getBVH wrapped – also the
//   BVHs the library builds itself); the colour factor of a fibre hit (the megakernel's hit, rindrWoolSetTint) and the
//   sheen like the raster's shells in the getSurfaceRecord wrapper; kernel feature 'wool'
// - hair (curves/; rindr-curves): the object flag in the record's spare word 38 (writeMaterialData hook), the BVH bounds
//   grown by the fibre radius (getBVH), the piece a hit leaves (CURVE_SKIP – the ray test passes it), the hair model's
//   frame and parameters in the surface record, and bsdfSample / bsdfEvalPdf wrapped: hair hits scatter by the hair model
//   (curves/hair-bsdf.js) – the library's own functions are kept from their assignment (reading this.fns gives proxies
//   that resolve to whatever is assigned: wrapping those recursed endlessly); kernel feature 'curves'
import { GLTFShadingModel } from 'three-gpu-pathtracer/src/webgpu/shadingModels/GLTFShadingModel.js';
import { rand1, rand2, RNG_INDEX_SCATTER_TYPE, RNG_INDEX_SCATTER_DIRECTION } from 'three-gpu-pathtracer/src/webgpu/nodes/random.wgsl.js';
import { StructTypeNode } from 'three/webgpu';
import { wgsl } from 'three/tsl';
import { materialMediumStruct, hitRecordStruct, scatterRecordStruct, materialStruct as libraryMaterialStruct } from 'three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js';
import { schlickFresnelVecFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/utils.wgsl.js';
import { getMaterialExtinctionFn } from 'three-gpu-pathtracer/src/webgpu/nodes/medium.wgsl.js';
import { contextProxy, contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { getSurfaceRecordFunc, getHitOpacityFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js';
import { PathtracerBVHComputeData } from 'three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js';
import { LightsInfoUniformStruct } from 'three-gpu-pathtracer/src/uniforms/LightsInfoUniformStruct.js';
import { ptStandIn } from './pt-stand-in.js';
import { kernelFeatures } from './kernel-features.js';
import { rindrFeature, rindrFeatureName } from './kernel-feature-tag.js';
import { SOAP_PT } from './materials/soap-pt.js';
import { GAUSS_PT } from './splat/gaussian-pt.js';
import { edgeBase, EDGE_WEAR_PT } from './materials/edges.js';
import { emits } from './emitters.js';
import { RindrAtlasTexture, TEX_LOD_CONE } from './pt-texture-lod.js';
import { TEX_LOD, uvScaleLod } from './texture-lod.js';
import { WOOL_PT } from './materials/wool-pt.js';
import { woolBounds } from './materials/wool-bounds.js';
import { growCurveBounds } from './curves/curve-mesh.js';
import { CURVE_SKIP } from './curves/curve-pt.js';
import { HAIR_PT } from './curves/hair-bsdf.js';

// the library's node material properties it traces (GLTFShadingModel.materialGraphOutputs) as a material shows them to
// it: only the nodes RINDR hands over for tracing (userData.ptGraph – pt-graphs.js); one object per material and
// ptGraph, so unchanged graphs keep the library's kernels (it compares the materials and nodes)
const graphSources = new WeakMap();
function graphSource(material, properties) {
    const ptGraph = material?.userData?.ptGraph ?? null;
    let source = graphSources.get(material);
    if (source && source.ptGraph === ptGraph) return source.object;
    const object = Object.create(material);
    for (const property of properties) {
        Object.defineProperty(object, property, { value: ptGraph?.nodes[property] ?? null, writable: true, enumerable: true, configurable: true });
    }
    source = { ptGraph, object };
    graphSources.set(material, source);
    return object;
}

// the struct's fogVolume field (an int, after "transparent"): word 65 of a material (GLTFShadingModel.writeMaterialsBuffer)
const FOG_VOLUME_WORD = 65;
// the object record's "visible" word (PathtracerBVHComputeData: RECORD_VISIBLE_WORD – not exported; check on every
// update that the library still writes it there); its spare words _alignment0 … 2 (37–39) are ours: 37 the block of the
// geometry's rounded edges (edges.js – the megakernel reads objectInfo._alignment0, rindr-edges), 38 hair (1: the
// triangles are curve pieces – objectInfo._alignment1, rindr-curves); 39 free
const RECORD_VISIBLE_WORD = 32;
const RECORD_EDGE_WORD = 37;
const RECORD_CURVE_WORD = 38;

// RINDR's material fields, appended to the library's struct (first member 4-aligned: starts right at its padded end)
export const OPENPBR_MAPS = ['diffuseRoughnessMap', 'coatColorMap', 'coatIorMap', 'coatDarkeningMap', 'attenuationColorMap', 'attenuationDistanceMap'];
const RINDR_MAPS = ['coatAnisotropyMap', ...OPENPBR_MAPS];
const RINDR_MEMBERS = {
    coatColor: 'vec3', coatIor: 'float',
    coatDarkening: 'float', coatAnisotropy: 'float', coatAnisotropyRotation: 'float',
    mediumTint: 'float',   // 1: the glass lobe does not tint (accurate subsurface – the medium brings the colour)
    ...Object.fromEntries(RINDR_MAPS.map(k => [k, 'int'])),
    edgeStrength: 'float',   // rounded edges (edges.js): the tilt's scale – the radius rides in anisotropyRotation
    edgeWear: 'float',       // … and how much its outer edges are polished (rindrEdgeWearShare)
    fresnelNormal: 'float',   // 1: a dielectric's gloss by Fresnel at the shading normal (rindr-fresnel-normal)
    ...Object.fromEntries(RINDR_MAPS.map(k => [`${k}Transform`, 'mat3'])),
};
const LIBRARY_LENGTH = libraryMaterialStruct.getLength();
const RINDR_OFFSET = {};
const RINDR_LENGTH = (() => {
    const size = { float: 1, int: 1, vec3: 3, mat3: 12 }, align = { float: 1, int: 1, vec3: 4, mat3: 4 };
    let o = LIBRARY_LENGTH;
    for (const [key, type] of Object.entries(RINDR_MEMBERS)) {
        o = Math.ceil(o / align[type]) * align[type];
        RINDR_OFFSET[key] = o;
        o += size[type];
    }
    return Math.ceil(o / 4) * 4;
})();
const rindrMaterialStruct = new StructTypeNode({ ...Object.fromEntries(libraryMaterialStruct.membersLayout.map(m => [m.name, m.type])), ...RINDR_MEMBERS }, 'Material');
if (rindrMaterialStruct.getLength() !== RINDR_LENGTH) console.error(`pt-shading: material struct ${rindrMaterialStruct.getLength()} words instead of ${RINDR_LENGTH} (three-gpu-pathtracer changed?)`);

// OpenPBR F82-tint for metals: Schlick, pulled towards specular × Schlick at mu = 1/7 (the "82°" point) – white = exactly
// Schlick (the library's conductor without tint)
const f82ConductorFresnelFunc = wgslTagFn/* wgsl */`
    fn rindrConductorFresnel( VdotH: f32, f0: vec3f, specular: vec3f ) -> vec3f {

        let mu = abs( VdotH );
        let schlick = ${ schlickFresnelVecFunc }( mu, f0, vec3f( 1.0 ) );
        let muBar = 1.0 / 7.0;
        let schlickBar = ${ schlickFresnelVecFunc }( muBar, f0, vec3f( 1.0 ) );
        let b = schlickBar * ( vec3f( 1.0 ) - specular );
        let w = mu * pow( 1.0 - mu, 6.0 ) / ( muBar * pow( 1.0 - muBar, 6.0 ) );
        return clamp( schlick - w * b, vec3f( 0.0 ), vec3f( 1.0 ) );

    }
`;

// the per-pixel transmission colour / depth of the medium a path last entered (rgb, a = distance) and its material + 1
const MEDIUM_MAP = wgsl(/* wgsl */`
var<private> rindrMediumMap: vec4f;
var<private> rindrMediumMapMaterial: u32;
`);

const rasterOnly = o => !!(o?.material?.userData?.cloud || o?.userData?.ptHidden || o?.isSplat);
const writeMaterialData = PathtracerBVHComputeData.prototype.writeMaterialData;
PathtracerBVHComputeData.prototype.writeMaterialData = function (info, writeOffset, targetBuffer) {
    writeMaterialData.call(this, info, writeOffset, targetBuffer);
    // (the record of the path tracer's data: three-mesh-bvh's with the library's material fields appended)
    const words = new Uint32Array(targetBuffer), record = writeOffset * this.structs.objectRecord.getLength();
    if (rasterOnly(info.object)) words[record + RECORD_VISIBLE_WORD] = 0;
    words[record + RECORD_EDGE_WORD] = edgeBase(info.object.geometry);
    words[record + RECORD_CURVE_WORD] = info.object.userData?.ptCurves ? 1 : 0;
};

// opaque area lights (scene-lights.js `opaque`, rindr-opaque-lights): the flag in the light record's `decay` word, which
// area lights do not use (LightsInfoUniformStruct packs 6 × 4 floats per light – position, type, colour, intensity, u,
// camera visibility, v, area, radius, decay …). A changed flag counts as changed light data
export const LIGHT_OPAQUE_WORD = 17;
const updateLights = LightsInfoUniformStruct.prototype.updateFrom;
LightsInfoUniformStruct.prototype.updateFrom = function (lights, iesTextures) {
    let changed = updateLights.call(this, lights, iesTextures);
    const data = this.tex.image.data, flags = lights.map(l => (l.isRectAreaLight && l.userData?.rindr?.opaque ? 1 : 0));
    // (area lights only: with spots and point lights the word is their falloff – 0 there: as bright at any distance)
    flags.forEach((f, i) => { if (lights[i].isRectAreaLight) data[i * 24 + LIGHT_OPAQUE_WORD] = f; });
    const key = flags.join('');
    if (key !== this._rindrOpaque) { this._rindrOpaque = key; this.tex.needsUpdate = true; changed = true; }
    return changed;
};

// the BVH of an object (its geometry's, or the one the library builds when there is none – also asynchronously): bounds
// grown over wool fibres (wool-bounds.js – tight again once a geometry carries no wool) and around hair pieces by their
// radius (growCurveBounds) – the traversal never reaches a fibre outside them. Called at every scene build, for every
// object and instance (several times each: both are idempotent)
const getBVH = PathtracerBVHComputeData.prototype.getBVH;
PathtracerBVHComputeData.prototype.getBVH = function (object, instanceId, rangeTarget) {
    const fit = bvh => {
        if (!bvh) return bvh;
        woolBounds(object, bvh);
        if (object.userData?.ptCurves && !bvh._rindrCurves) growCurveBounds(bvh);
        return bvh;
    };
    const bvh = getBVH.call(this, object, instanceId, rangeTarget);
    return bvh instanceof Promise ? bvh.then(fit) : fit(bvh);
};

export class RindrShadingModel extends GLTFShadingModel {
    constructor(options) {
        super({ conductorFresnel: f82ConductorFresnelFunc, ...options });
        // node graphs: the library collects them from the graph sources, and its graph index of a stand-in is the original's
        const graphs = this.materialGraphs, properties = this.materialGraphOutputs.map(o => o.property);
        const update = graphs.update.bind(graphs), graphIndex = graphs.getGraphIndex.bind(graphs);
        graphs.update = (materials, outputs) => update(materials.map(m => graphSource(m, properties)), outputs);
        graphs.getGraphIndex = m => graphIndex(graphSource(this._originalOf?.get(m) ?? m, properties));
        this.textureAtlas.dispose();
        this.textureAtlas = new RindrAtlasTexture();   // with mip tiles (texture filtering)
    }

    updateFunctions() {
        // the library's own functions as assigned (this.fns hands out proxies that resolve to the current assignment)
        const fns = this.fns, own = {};
        this.fns = new Proxy(fns, { set(target, key, value) { own[key] = value; target[key] = value; return true; } });
        try {
            super.updateFunctions();
        } finally {
            this.fns = fns;
        }
        this.structs.material = rindrMaterialStruct;
        // as the library's, with only fogVolume 1 its fog – 2–6 are RINDR's special materials (ptVolume); the extinction
        // of a material with transmission colour / depth maps from the point the path entered it (see above)
        const materials = contextProxy('shadingModel.storage.materials');
        this.fns.getMaterialMedium = wgslTagFn/* wgsl */`
            ${ [MEDIUM_MAP] }
            fn getMaterialMedium( materialIndex: u32 ) -> ${ materialMediumStruct } {

                let material = &${ materials }[ materialIndex ];
                var medium: ${ materialMediumStruct };
                var attenuation = vec4f( material.attenuationColor, material.attenuationDistance );
                if ( rindrMediumMapMaterial == materialIndex + 1u ) {

                    attenuation = rindrMediumMap;

                }
                medium.extinction = ${ getMaterialExtinctionFn }( attenuation.rgb, attenuation.a );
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
                ${ rindrFeature('cutout')/* wgsl */`
                return ${ getHitOpacityFunc }( materialIndex, objectAlpha, indices, attributesOffset, barycoord, side );
                ` }
                // nothing see-through in the scene: only the side counts (the library's test reads two textures, and the
                // compiler copies it into every ray test – a third of the glass kernel)
                ${ rindrFeature('cutout', true)/* wgsl */`
                let shownSide = ${ materials }[ materialIndex ].side;
                return select( 1.0, 0.0, side != 0.0 && shownSide != 0.0 && side != shownSide );
                ` }

            }
        `;
        // the library's surface record (built as GLTFShadingModel.updateFunctions does – its members are proxies that
        // resolve to whatever is assigned, so the assigned one cannot be wrapped), then RINDR's changes to it
        const attributes = contextProxy('bvhData.structs.attributes');
        const sampleMap = wgslTagFn/* wgsl */`
            fn rindrSampleMap( map: i32, transform: mat3x3f, vertexData: ${ attributes } ) -> vec4f {

                return ${ this.fns.sampleTexel }( ( transform * vec3f( ${ contextProxyFn('bvhData.fns.getUvFromChannel') }( vertexData, map ), 1.0 ) ).xy, map, ${ uvScaleLod('transform') } );

            }
        `;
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

                ${ [MEDIUM_MAP] }
                ${ [TEX_LOD.decl] }
                ${ [WOOL_PT.tint] }
                ${ [EDGE_WEAR_PT.decl] }
                // texture filtering: the footprint of this hit (uv channel of the first map the material has)
                var uvMap = material.map;
                uvMap = select( uvMap, material.normalMap, uvMap == -1 );
                uvMap = select( uvMap, material.roughnessMap, uvMap == -1 );
                uvMap = select( uvMap, material.metalnessMap, uvMap == -1 );
                uvMap = select( uvMap, material.alphaMap, uvMap == -1 );
                uvMap = select( uvMap, material.emissiveMap, uvMap == -1 );
                uvMap = select( uvMap, material.bumpMap, uvMap == -1 );
                uvMap = select( uvMap, 0, uvMap == -1 && material.graphIndex >= 0 );   // a traced graph reads uv channel 0
                ${ TEX_LOD_CONE }( hit, vertexData.position.xyz, uvMap );
                var surf = ${ surfaceRecord }( material, objectColor, vertexData, hit, view, blurRoughness );

                // edge wear (edges.js): the share of the roughness left, set by the megakernel at this hit (0 = none)
                if ( rindrEdgeWearShare > 0.0 && material.edgeWear > 0.0 ) {

                    surf.roughness = max( surf.roughness * rindrEdgeWearShare, min( surf.roughness, 0.045 ) );

                }
                rindrEdgeWearShare = 0.0;

                // OpenPBR (rindr-openpbr): base_diffuse_roughness per pixel × the map's red channel (three.js r187 raster: the same)
                if ( material.diffuseRoughnessMap != -1 ) {

                    surf.diffuseRoughness *= ${ sampleMap }( material.diffuseRoughnessMap, material.diffuseRoughnessMapTransform, vertexData ).r;

                }

                // coat colour, IOR, darkening – colour and darkening multiply their maps, the IOR map carries 0..1 = 1.0..3.0
                surf.coatIor = max( material.coatIor, 1.0 );
                surf.coatColor = material.coatColor;
                surf.coatDarkening = material.coatDarkening;
                if ( material.coatColorMap != -1 ) {

                    surf.coatColor *= ${ sampleMap }( material.coatColorMap, material.coatColorMapTransform, vertexData ).rgb;

                }
                if ( material.coatIorMap != -1 ) {

                    surf.coatIor = 1.0 + 2.0 * ${ sampleMap }( material.coatIorMap, material.coatIorMapTransform, vertexData ).r;

                }
                if ( material.coatDarkeningMap != -1 ) {

                    surf.coatDarkening *= ${ sampleMap }( material.coatDarkeningMap, material.coatDarkeningMapTransform, vertexData ).r;

                }

                // coat_roughness_anisotropy: alpha_t = r² sqrt( 2 / ( 1 + ( 1 - a )² ) ), alpha_b = ( 1 - a ) alpha_t; strength and
                // direction the material's, per pixel × its map (RG direction turns the rotation, B strength – swirl marks)
                var coatA = clamp( material.coatAnisotropy, 0.0, 1.0 );
                var coatDir = vec2f( cos( material.coatAnisotropyRotation ), sin( material.coatAnisotropyRotation ) );
                if ( material.coatAnisotropyMap != -1 ) {

                    let coatTex = ${ sampleMap }( material.coatAnisotropyMap, material.coatAnisotropyMapTransform, vertexData );
                    let coatMd = coatTex.rg * 2.0 - vec2f( 1.0 );
                    coatA *= coatTex.b;
                    if ( length( coatMd ) > 1e-5 ) {

                        let d = normalize( coatMd );
                        coatDir = vec2f( coatDir.x * d.x - coatDir.y * d.y, coatDir.y * d.x + coatDir.x * d.y );

                    }

                }
                let coatAlphaT = min( surf.clearcoatRoughness * surf.clearcoatRoughness * sqrt( 2.0 / ( 1.0 + ( 1.0 - coatA ) * ( 1.0 - coatA ) ) ), 1.0 );
                surf.coatAlpha = vec2f( coatAlphaT, max( ( 1.0 - coatA ) * coatAlphaT, 1e-4 ) );
                // the coat's frame along its own tangent (OpenPBR geometry_coat_tangent: the surface tangent turned by the
                // coat's rotation) – the library's is an arbitrary frame around the coat normal (isotropic)
                if ( surf.clearcoat > 0.0 && coatA > 0.0 && length( vertexData.tangent.xyz ) > 0.0 && vertexData.tangent.w != 0.0 ) {

                    let cn = surf.clearcoatNormal;
                    let ct = normalize( vertexData.tangent.xyz - cn * dot( cn, vertexData.tangent.xyz ) );
                    let cb = cross( cn, ct ) * vertexData.tangent.w;
                    surf.clearcoatBasis = mat3x3f( ct * coatDir.x + cb * coatDir.y, cb * coatDir.x - ct * coatDir.y, cn );
                    surf.clearcoatInvBasis = transpose( surf.clearcoatBasis );

                }

                // the fuzz weight alone (OpenPBR fuzz_weight): a node graph drives it through sheenColorMap (weight × the map's
                // strongest channel relative to the colour's)
                let fuzzBase = max( max( material.sheenColor.r, material.sheenColor.g ), material.sheenColor.b );
                surf.fuzzWeight = material.sheen * select( 1.0, clamp( max( max( surf.sheenColor.r, surf.sheenColor.g ), surf.sheenColor.b ) / max( fuzzBase, 1e-4 ), 0.0, 1.0 ), fuzzBase > 1e-4 );

                // Fresnel at the shading normal (rindr-fresnel-normal)
                surf.fresnelNormal = material.fresnelNormal;

                // the glass lobe's tint: the base colour, white for accurate subsurface (the medium brings the colour)
                surf.transmissionTint = mix( surf.color, vec3f( 1.0 ), material.mediumTint );

                // transmission colour / depth per pixel (OpenPBR transmission_color / _depth: × the attenuation colour / distance) –
                // where the path enters, for the medium it enters (getMaterialMedium)
                if ( hit.side > 0.0 && ( material.attenuationColorMap != -1 || material.attenuationDistanceMap != -1 ) ) {

                    var mapColor = material.attenuationColor;
                    var mapDistance = material.attenuationDistance;
                    if ( material.attenuationColorMap != -1 ) {

                        mapColor *= ${ sampleMap }( material.attenuationColorMap, material.attenuationColorMapTransform, vertexData ).rgb;

                    }
                    if ( material.attenuationDistanceMap != -1 ) {

                        mapDistance *= max( ${ sampleMap }( material.attenuationDistanceMap, material.attenuationDistanceMapTransform, vertexData ).r, 1e-3 );

                    }
                    rindrMediumMap = vec4f( mapColor, mapDistance );
                    rindrMediumMapMaterial = u32( ${ contextProxy('bvhData.storage.objects') }[ hit.objectIndex ].materialIndex ) + 1u;

                }
                ${ rindrFeature('soap')/* wgsl */`
                // soap film: thickness (nm) from the swirl noise in world space
                if ( material.fogVolume == 5 ) {

                    surf.iridescenceThickness = ${ SOAP_PT.thickness }( vertexData.position.xyz, vertexData.normal.xyz, material.iridescenceThicknessMinimum, material.sheenRoughness, max( material.iridescenceThicknessMaximum, 1e-9 ) );

                }
                ` }
                ${ rindrFeature('wool')/* wgsl */`
                // wool (wool-pt.js): a fibre hit darker towards the roots, tinted per fibre (the factor from the hit –
                // rindrWoolSetTint), the sheen in the colour like the raster's shells
                if ( material.fogVolume == 4 && rindrWoolTint > 0.0 ) {

                    surf.color = min( surf.color * rindrWoolTint, vec3f( 1.0 ) );
                    surf.sheenColor = min( surf.color * ${ WOOL_PT.sheen }, vec3f( 1.0 ) );

                }
                rindrWoolTint = 0.0;
                ` }
                ${ rindrFeature('curves')/* wgsl */`
                // hair (curves/): the piece this hit leaves (the ray test passes it and its neighbours on the hair – for the
                // light samples and the next bounce; 0 for other surfaces), the hair model's frame (x along the fibre, z
                // across it towards the viewer) and parameters (rindrHair: on, h = offset across the fibre, β_m from the
                // roughness, β_n from the sheen roughness; rindrHairSigma: absorption from the colour – Chiang et al. – and
                // η from the IOR) – every material on hair scatters as hair
                let hairPiece = ${ contextProxy('bvhData.storage.objects') }[ hit.objectIndex ]._alignment1 != 0u;
                ${ CURVE_SKIP } = select( vec4u( 0u ), vec4u( u32( hit.objectIndex ) + 1u, hit.indices.x, hit.indices.y, 0u ), hairPiece );
                if ( hairPiece ) {

                    let hT = normalize( vertexData.tangent.xyz );
                    var hZ = view - hT * dot( view, hT );
                    hZ = select( hit.normal, normalize( hZ ), dot( hZ, hZ ) > 1e-12 );
                    let hY = cross( hZ, hT );
                    surf.normalBasis = mat3x3f( hT, hY, hZ );
                    surf.normalInvBasis = transpose( surf.normalBasis );
                    let hBn = clamp( surf.sheenRoughness, 0.05, 1.0 );
                    let hF = 5.969 - 0.215 * hBn + 2.532 * hBn * hBn - 10.73 * hBn * hBn * hBn + 5.574 * hBn * hBn * hBn * hBn + 0.245 * hBn * hBn * hBn * hBn * hBn;
                    let hLog = log( max( surf.color, vec3f( 1e-4 ) ) ) / hF;
                    surf.rindrHair = vec4f( 1.0, clamp( dot( hit.normal, hY ), - 1.0, 1.0 ), clamp( surf.roughness, 0.02, 1.0 ), hBn );
                    surf.rindrHairSigma = vec4f( hLog * hLog, max( surf.ior, 1.01 ) );

                }
                ` }
                rindrTexLod = vec3f( 0.0 );   // every later read at full resolution (shadow rays, alpha tests …)
                return surf;

            }
        `;
        this._hairFunctions(own);
    }

    // hair hits (rindrHair.x set in the surface record) scatter by the hair model; everything else by the library's BSDF
    // (its own functions, kept from their assignment). Values as the library takes them: f · cos and the pdf in solid
    // angle. Without hair in the scene: only the library's call
    _hairFunctions(own) {
        const surfaceRecord = this.structs.surfaceRecord;
        this.fns.bsdfSample = wgslTagFn/* wgsl */`
            fn rindrBsdfSample( hit: ${ hitRecordStruct }, surf: ${ surfaceRecord }, worldWo: vec3f ) -> ${ scatterRecordStruct } {

                ${ rindrFeature('curves')/* wgsl */`
                if ( surf.rindrHair.x > 0.5 ) {

                    var result: ${ scatterRecordStruct };
                    let wo = normalize( surf.normalInvBasis * worldWo );
                    let hs = ${ HAIR_PT.sample }( wo, surf.rindrHair.y, surf.rindrHairSigma.xyz, surf.rindrHair.z, surf.rindrHair.w, ${ HAIR_PT.alpha }, surf.rindrHairSigma.w, ${ rand1 }( ${ RNG_INDEX_SCATTER_TYPE } ), ${ rand2 }( ${ RNG_INDEX_SCATTER_DIRECTION } ) );
                    result.direction = normalize( surf.normalBasis * hs[ 0 ].xyz );
                    result.pdf = hs[ 0 ].w;
                    result.color = hs[ 1 ].xyz;
                    result.isTransmissive = false;
                    return result;

                }
                ` }
                return ${ own.bsdfSample }( hit, surf, worldWo );

            }
        `;
        this.fns.bsdfEvalPdf = wgslTagFn/* wgsl */`
            fn rindrBsdfEvalPdf( hit: ${ hitRecordStruct }, surf: ${ surfaceRecord }, worldWo: vec3f, worldWi: vec3f ) -> ${ scatterRecordStruct } {

                ${ rindrFeature('curves')/* wgsl */`
                if ( surf.rindrHair.x > 0.5 ) {

                    var result: ${ scatterRecordStruct };
                    let wo = normalize( surf.normalInvBasis * worldWo );
                    let wi = normalize( surf.normalInvBasis * worldWi );
                    let e = ${ HAIR_PT.eval }( wo, wi, surf.rindrHair.y, surf.rindrHairSigma.xyz, surf.rindrHair.z, surf.rindrHair.w, ${ HAIR_PT.alpha }, surf.rindrHairSigma.w );
                    result.direction = worldWi;
                    result.color = e.xyz;
                    result.pdf = e.w;
                    result.isTransmissive = false;
                    return result;

                }
                ` }
                return ${ own.bsdfEvalPdf }( hit, surf, worldWo, worldWi );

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

    // the data of each material from its stand-in; our special materials' code (ptVolume) into the fogVolume word; RINDR's
    // fields: the library writes its struct back to back (its own length) into a buffer of ours – spread out, then ours
    writeMaterialsBuffer(materials) {
        const standIns = materials.map(m => kernelFeatures.see(ptStandIn(m), m));
        this._originalOf = new Map(standIns.map((m, i) => [m, materials[i]]));
        const result = super.writeMaterialsBuffer(standIns);
        this._originalOf = null;
        const length = this.structs.material.proxyNode.getLength();
        const data = result.materialData;
        const floats = new Float32Array(data.buffer, data.byteOffset, data.length);
        for (let i = standIns.length - 1; i > 0; i--) data.copyWithin(i * length, i * LIBRARY_LENGTH, (i + 1) * LIBRARY_LENGTH);
        const field = (m, key, def) => this.getField(m, key, def);
        standIns.forEach((m, i) => {
            const base = i * length;
            if (m.ptVolume) data[base + FOG_VOLUME_WORD] = m.ptVolume;
            floats.fill(0, base + LIBRARY_LENGTH, base + length);
            const at = key => base + RINDR_OFFSET[key];
            const coat = m.coatColor;
            floats.set(coat ? [coat.r, coat.g, coat.b] : [1, 1, 1], at('coatColor'));
            floats[at('coatIor')] = field(m, 'coatIor', 1.5);
            floats[at('coatDarkening')] = field(m, 'coatDarkening', 0);
            floats[at('coatAnisotropy')] = field(m, 'coatAnisotropy', 0);
            floats[at('coatAnisotropyRotation')] = field(m, 'coatAnisotropyRotation', 0);
            floats[at('mediumTint')] = field(m, 'mediumTint', 0);
            floats[at('edgeStrength')] = field(m, 'edgeStrength', 1);
            floats[at('edgeWear')] = field(m, 'edgeWear', 0);
            floats[at('fresnelNormal')] = field(m, 'fresnelNormal', 0) > 0 ? 1 : 0;
            for (const key of RINDR_MAPS) {
                data[at(key)] = this.getTextureDescriptor(m, key);
                this.writeTextureMatrixToArray(m, key, floats, at(`${key}Transform`));
            }
        });
        return result;
    }

    // the library's features and RINDR's (RINDR_<NAME> – collected while the materials were written; rindrFeature in the
    // patches' code): a changed set rebuilds the kernels
    updateFeatures() {
        const before = this.features.getUsedFeatures().sort().join();
        super.updateFeatures();
        for (const name of kernelFeatures.current) this.features.setUsed(rindrFeatureName(name));
        if (kernelFeatures.passes) this.features.setUsed(rindrFeatureName('passes'));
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
