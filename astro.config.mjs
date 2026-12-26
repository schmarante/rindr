// @ts-check
import { defineConfig } from 'astro/config';
import { loadEnv } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

// Kernel features (src/scripts/kernel-features.js): the code of a feature is marked (gate()), the kernel is built with
// the features the scene needs – otherwise: the library's code it replaced (or nothing)
const KERNEL_FEATURES_MODULE = fileURLToPath(new URL('./src/scripts/kernel-features.js', import.meta.url));
const KERNEL_FEATURE_TAG_MODULE = fileURLToPath(new URL('./src/scripts/kernel-feature-tag.js', import.meta.url));
// a patch's code kept only when the scene needs one of the features (kernel-features.js – comma separated): a region
// of the library's kernel template through rindrFeature (kernel-feature-tag.js; the library's own ifFeature way – the
// set is reported by RINDR's shading model, pt-shading.js); otherwise: code when none is needed. The patched module
// needs the import – withRindrFeature(code).
const gate = (features, code, otherwise = '') => `\${ __rindrFeature( '${features}' )/* wgsl */\`${code}\` }`
  + (otherwise ? `\${ __rindrFeature( '${features}', true )/* wgsl */\`${otherwise}\` }` : '');
const withRindrFeature = code => (code.includes('as __rindrFeature }') ? code
  : `import { rindrFeature as __rindrFeature } from ${JSON.stringify(fileURLToPath(new URL('./src/scripts/kernel-feature-tag.js', import.meta.url)))};\n` + code);

// Patches three-gpu-pathtracer's megakernel (fails loudly if the library changed – check on every update):
// - shadow catcher (src/scripts/shadow-catcher.js): matte branch → src/scripts/shadow-catcher.patch.wgsl, incl. ground
//   reflection / puddles (src/scripts/ground-reflection.js: GROUND_SURFACE_WGSL)
// - background dome (src/scripts/background-dome.js): every background/environment lookup of a ray goes
//   through domeDirection(ray.origin, ray.direction) – camera rays, reflections and refractions
const SHADOW_CATCHER_MODULE = fileURLToPath(new URL('./src/scripts/shadow-catcher.js', import.meta.url));
const DOME_MODULE = fileURLToPath(new URL('./src/scripts/background-dome.js', import.meta.url));
const GROUND_MODULE = fileURLToPath(new URL('./src/scripts/ground-reflection.js', import.meta.url));
const SHADOW_CATCHER_PATCH = fileURLToPath(new URL('./src/scripts/shadow-catcher.patch.wgsl', import.meta.url));
const FISHEYE_MODULE = fileURLToPath(new URL('./src/scripts/fisheye.js', import.meta.url));
// bucket rendering (distributed rendering, src/scripts/distributed/bucket.js): fisheye ray and noise in the full image
const BUCKET_MODULE = fileURLToPath(new URL('./src/scripts/distributed/bucket.js', import.meta.url));
// fisheye ray + depth of field with a spherical focus surface (distance along the ray) and the aperture
// perpendicular to the ray – the shim's flat focal plane divides by dot( direction, forward ) (0 at 90°)
const FISHEYE_DOF = `
			if ( \${ __FISHEYE }( \${ __BUCKET_UV }( uv ) * 2.0 - vec2f( 1.0 ), \${ cameraWorldMatrix }, ray ) ) {

				let fisheyeFocus = ray.origin + ray.direction * \${ focusDistance };
				var fisheyeAperture = \${ sampleAperture }( \${ apertureBlades }, \${ rand3 }( \${ RNG_INDEX_APERTURE_SAMPLE } ) );
				fisheyeAperture = \${ rotateVector }( fisheyeAperture * \${ bokehSize } * 0.5 * 1e-3, \${ apertureRotation } )
					* vec2f( \${ anamorphicRatio }, 1.0 / \${ anamorphicRatio } );
				let fisheyeUp = normalize( ( \${ cameraWorldMatrix } * vec4f( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
				let fisheyeHelper = select( fisheyeUp, normalize( ( \${ cameraWorldMatrix } * vec4f( 1.0, 0.0, 0.0, 0.0 ) ).xyz ), abs( dot( fisheyeUp, ray.direction ) ) > 0.99 );
				let fisheyeX = normalize( cross( ray.direction, fisheyeHelper ) );
				let fisheyeY = cross( fisheyeX, ray.direction );
				ray.origin += fisheyeX * fisheyeAperture.x + fisheyeY * fisheyeAperture.y;
				ray.direction = normalize( fisheyeFocus - ray.origin );
				return true;

			}`;
// (three-gpu-pathtracer 0.0.29+: the matte test comes after the surface record – the shadow catcher reads the hit in
// world space from vertexData; light samples of its own through the library's randomLightSample / environment sampleDir,
// pulled into the kernel as context proxies like the library's own; "catcher off" is an alpha pass through)
function shadowCatcherPatch() {
  const anchor = /\n(\t+)let isMatte = \$\{ isMatteFn \}\( surface \) && hit\.bounce == 0u;\n\t+if \( isMatte \) \{\s*resultColor = vec4f\( 0\.0 \);\s*break;\s*\}/;
  return {
    name: 'rindr-shadow-catcher',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      // fisheye lens (src/scripts/fisheye.js): the base camera ray of the PhysicalCamera gets the fisheye direction
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/shims/PhysicalCameraShim.js')) {
        const base = '*ray = ${ ndcToCameraRay }( ndc, ${ cameraWorldMatrix }, ${ inverseProjectionMatrix } );';
        if (code.split(base).length !== 2) this.error('rindr-fisheye: base ray not found exactly once in PhysicalCameraShim.js (three-gpu-pathtracer changed?)');
        code = code.replace(base, () => base + FISHEYE_DOF);
        return { code: `import { FISHEYE_RAY as __FISHEYE } from ${JSON.stringify(FISHEYE_MODULE)};\n`
          + `import { BUCKET_UV_WGSL as __BUCKET_UV } from ${JSON.stringify(BUCKET_MODULE)};\n` + code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const once = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-shadow-catcher: ${from} not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      once(anchor, (m, tab) => `\n${tab}` + gate('ground', readFileSync(SHADOW_CATCHER_PATCH, 'utf8'), m.slice(1 + tab.length)));
      // the light sampling of the catcher: a light by its index, a direction of the environment, the number of lights
      once("const sampleLightFn = proxyFn( 'lightsInfo.value.sampleLight', params );", m => m
        + "\n\t\tconst __scRandomLightSample = proxyFn( 'lightsInfo.value.randomLightSample', params );"
        + "\n\t\tconst __scSampleEnvDir = proxy( 'envInfo.value.sampleDir', params );"
        + "\n\t\tconst __scLightsCount = proxy( 'lightsInfo.value.countNode', params );");
      // ground reflection, model only (shadow-catcher.patch.wgsl): the reflection ray's next segment decides –
      // a miss ends the path (the ground was already counted), a hit takes the counted ground back
      // scMirrorTaken: the take-back happened in this segment – a volume box passed without scattering (volume walk,
      // rindr-cloud) arms the check again (the ray went on to the HDRI with the background hidden)
      once(/\n(\t+)for \( var bounce = 0u; bounce < maxBounces; bounce \+\+ \) \{/, m => '\n\t\t\t\tvar scMirrorBg = vec3f( 0.0 );\n\t\t\t\tvar scMirrorPending = false;\n\t\t\t\tvar scMirrorTaken = false;' + m);
      once(/let surfaceDist = select\( \$\{ LIGHT_FAR_DISTANCE \}, hitResult\.dist, didHitSurface \);\n/, m => m + `
					scMirrorTaken = false;
					if ( scMirrorPending ) {

						scMirrorPending = false;
						if ( ! didHitSurface ) {

							break;

						}
						resultColor -= vec4f( scMirrorBg, 0.0 );
						scMirrorTaken = true;

					}
`);
      // background dome: the three lookups by ray direction
      for (const [from, to] of [
        ['${ sampleBackground }( ray.direction, rng )', '${ sampleBackground }( ${ __DOME }( ray.origin, ray.direction, ${ rand1 }( 130u ) ), rng )'],
        ['${ sampleEnvColor }( ray.direction ).rgb * throughputColor * misWeight', '${ sampleEnvColor }( ${ __DOME }( ray.origin, ray.direction, ${ rand1 }( 130u ) ) ).rgb * throughputColor * misWeight'],
        ['let env = ${ sampleEnvColor }( ray.direction );', 'let env = ${ sampleEnvColor }( ${ __DOME }( ray.origin, ray.direction, ${ rand1 }( 130u ) ) );'],
      ]) once(from, () => to);
      return {
        code: withRindrFeature(`import { SHADOW_CATCHER as __SC } from ${JSON.stringify(SHADOW_CATCHER_MODULE)};\n` +
          `import { DOME_DIRECTION as __DOME } from ${JSON.stringify(DOME_MODULE)};\n` +
          `import { GROUND_SURFACE_WGSL as __GROUND } from ${JSON.stringify(GROUND_MODULE)};\n` + code),
        map: null,
      };
    },
  };
}

// Bucket rendering (distributed rendering): the megakernel seeds its sampler with the full image's pixel – every
// bucket would otherwise repeat the same noise pattern (src/scripts/distributed/bucket.js). three-gpu-pathtracer 0.0.29+:
// rngInit( globalSeed, pixel, sampleCount, 0 ) – the pixel still counts from the bottom (only the stored colour rows go
// top down). Kept as a source patch rather than the library's setRandom: the HQ accelerator recognises the megakernel
// by this patch's buffer (native/accelerator.js). Fails loudly if the library changed – check on every update.
function bucketPatch() {
  return {
    name: 'rindr-bucket',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const from = '${ rngInit }( globalSeed, indexUV.xy, sampleCount, 0 );';
      if (code.split(from).length !== 2) this.error('rindr-bucket: rngInit not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      return {
        code: `import { BUCKET_PIXEL_WGSL as __BUCKET_PIXEL } from ${JSON.stringify(BUCKET_MODULE)};\n`
          + code.replace(from, () => '${ rngInit }( globalSeed, ${ __BUCKET_PIXEL }( indexUV.xy ), sampleCount, 0 );'),
        map: null,
      };
    },
  };
}

// Glowing marble (marble.js, the stand-in's values: pt-stand-in.js – fails loudly if the library changed, check on every
// update): flag in the fogVolume word (ptVolume 2, RINDR's shading model), colour/scale/intensity in the sheen/iridescence
// fields (off for these materials); the megakernel adds the glow seen through a front face (MARBLE_WGSL in marble-pt.js,
// same function as the raster view) as emission, in the hit block before the surface's own. Wavefront kernels: no glow.
const MARBLE_MODULE = fileURLToPath(new URL('./src/scripts/materials/marble-pt.js', import.meta.url));
const MARBLE_EMISSION = `
						// RINDR glowing marble (marble.js): the veins inside, seen through the front face
						if ( materialInfo.fogVolume == 2 && hit.side > 0.0 ) {

							let mbOrigin = ( objectInfo.inverseMatrixWorld * vec4f( vertexData.position.xyz, 1.0 ) ).xyz;
							let mbDir = normalize( ( objectInfo.inverseMatrixWorld * vec4f( ray.direction, 0.0 ) ).xyz );
							let mbCos = saturate( abs( dot( hit.normal, ray.direction ) ) );
							let mbFresnel = 0.04 + 0.96 * pow( 1.0 - mbCos, 5.0 );
							let mbGlow = \${ __MARBLE }( mbOrigin, mbDir, materialInfo.sheenColor, materialInfo.sheenRoughness, materialInfo.iridescenceThicknessMinimum, \${ rand1 }( 150u ) );
							resultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * mbGlow * ( 1.0 - mbFresnel ), bounce ), 0.0 );

						}
`;
function marblePatch() {
  return {
    name: 'rindr-marble',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const anchor = /\n(\t+)\/\/ emission, gathered below\n/;
      if ((code.match(new RegExp(anchor.source, 'g')) || []).length !== 1) this.error('rindr-marble: "// emission, gathered below" not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      code = code.replace(anchor, m => '\n' + gate('marble', MARBLE_EMISSION) + m);
      return { code: `import { MARBLE_WGSL as __MARBLE } from ${JSON.stringify(MARBLE_MODULE)};\n` + withRindrFeature(code), map: null };
    },
  };
}

// OpenPBR in the path tracer (notes/material-format.md): what three-gpu-pathtracer's glTF model does not cover – coat
// IOR (fixed 1.5 there), coat colour (tints everything below the coat), coat darkening, coat anisotropy, the metal edge
// after OpenPBR's F82-tint with specular_color, fuzz (LTC, src/scripts/fuzz.patch.js) on top of the coat instead of the
// Charlie sheen below it, the coat over a relief, maps of the OpenPBR inputs without a slot there. The material fields,
// the values per pixel and the F82 function are RINDR's shading model (pt-shading.js – no source patch); here only what
// is the library's source: the surface record's extra fields and the BSDF (GLTFShadingModel – the light passes copy its
// bsdfEval later, so the changes stay there). Also the glass lobe's tint (transmissionTint: the base colour, white for
// accurate subsurface – the medium brings the colour) in its three √-lines. Fails loudly if the library changed.
// OpenPBR coat_darkening: light the coat reflects back down darkens the base, Δ = ( 1 − K ) / ( 1 − E_b K ) with K the
// coat's internal reflectance – rough base K_r = 1 − ( 1 − E_F ) / η² (E_F: hemispherical Fresnel, analytic fit of the
// spec), smooth base K_s = Fresnel at the view; K = mix( K_s, K_r, r_b ), r_b = mix( mix( 1, r, ξF ), r, metalness);
// E_b: the base's albedo (dielectric: base colour, glass: its Fresnel; metal: its colour); applied as mix( 1, Δ, C δ )
const COAT_DARKENING = tab => `${tab}if ( surf.coatDarkening > 0.0 ) {
${tab}	let ce = surf.coatIor;
${tab}	let cEF = log( ( 10893.0 * ce - 1438.2 ) / ( - 774.4 * ce * ce + 10212.0 * ce + 1.0 ) );
${tab}	let cKr = 1.0 - ( 1.0 - cEF ) / ( ce * ce );
${tab}	let cKs = \${ schlickFresnelFunc }( clamp( NdotVc, 0.0, 1.0 ), \${ iorToF0Func }( ce ) );
${tab}	let cFs = \${ schlickFresnelFunc }( clamp( NdotV, 0.0, 1.0 ), surf.f0 );
${tab}	let cRb = mix( mix( 1.0, surf.roughness, clamp( surf.specularIntensity * cFs, 0.0, 1.0 ) ), surf.roughness, surf.metalness );
${tab}	let cK = mix( cKs, cKr, cRb );
${tab}	let cEb = mix( mix( surf.color, vec3f( cFs ), surf.transmission ), surf.color, surf.metalness );
${tab}	let cDelta = ( 1.0 - cK ) / max( vec3f( 1.0 ) - cEb * cK, vec3f( 1e-4 ) );
${tab}	attenuation *= mix( vec3f( 1.0 ), cDelta, surf.clearcoat * surf.coatDarkening );
${tab}}
`;
// OpenPBR fuzz (Zeltner et al. 2022) in place of the Charlie sheen – src/scripts/fuzz.patch.js
const FUZZ_PATCH = fileURLToPath(new URL('./src/scripts/fuzz.patch.js', import.meta.url));
const GLASS_TINT = 'let transmissionTint = select( sqrt( surf.color ), surf.color, surf.thinWall );';
const RINDR_GLASS_TINT = 'let transmissionTint = select( sqrt( surf.transmissionTint ), surf.transmissionTint, surf.thinWall );';
function openPbrPatch() {
  return {
    name: 'rindr-openpbr',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-openpbr: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      const replaceAll = (from, to, count) => {
        const n = code.split(from).length - 1;
        if (n !== count) this.error(`rindr-openpbr: ${from} found ${n}× instead of ${count}× in ${name} (three-gpu-pathtracer changed?)`);
        code = code.split(from).join(to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js')) {
        // surface record (set in RINDR's getSurfaceRecord wrapper, pt-shading.js)
        replaceOnce(/\n(\t)clearcoatRoughness: 'f32',\n/, (m, tab) => `${m}${tab}// rindr-openpbr (pt-shading.js)\n${tab}coatIor: 'f32',\n${tab}coatColor: 'vec3f',\n${tab}coatDarkening: 'f32',\n${tab}coatAlpha: 'vec2f',\n${tab}fuzzWeight: 'f32',\n${tab}transmissionTint: 'vec3f',\n`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/sheen.wgsl.js')) {
        replaceOnce(/\n\/\/ See Section 5, Layering[^\n]*\n(?:\/\/[^\n]*\n)*export const sheenAlbedoScalingFunc[\s\S]*$/, () => '\n' + readFileSync(FUZZ_PATCH, 'utf8'));
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js')) {
        // the glass lobe's reflect / refract choice (transmissionFresnel) weighs the transmission by the same tint
        replaceOnce(GLASS_TINT, () => RINDR_GLASS_TINT);
        return { code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/shadingModels/GLTFShadingModel.js')) return null;
      // OpenPBR: the fuzz on top of the coat (glTF: under it) – the whole sheen feature block moves in front of the coat's
      // (inside the coat's block it would only compile with a coat); what lies below × (1 − weight × E( view )) instead of
      // the reciprocal albedo scaling with the fuzz colour
      const sheenBlock = /\n(\t+)\$\{ ifFeature\( 'SHEEN' \)\/\* wgsl \*\/`\n\t+\/\/ sheen\n[\s\S]*?\n\1` \}\n/;
      const block = code.match(sheenBlock);
      if (!block) this.error('rindr-openpbr: sheen block not found in GLTFShadingModel.js (three-gpu-pathtracer changed?)');
      replaceOnce(sheenBlock, '\n');
      replaceOnce(/\n(\t+)\$\{ ifFeature\( 'CLEARCOAT' \)\/\* wgsl \*\/`\n\t+\/\/ clearcoat\n\t+if \( NdotL > 0\.0 && surf\.clearcoat > 0\.0 \) \{\n/,
        m => block[0].replace('// sheen', '// sheen (rindr-openpbr: OpenPBR fuzz, on top of the coat)') + m.slice(1));
      replaceOnce('attenuation *= mix( 1.0, ${ sheenAlbedoScalingFunc }( ctx.V, ctx.L, surf ), surf.sheen );', 'attenuation *= 1.0 - surf.fuzzWeight * ${ sheenAlbedoScalingFunc }( ctx.V, ctx.L, surf );');
      // coat IOR: its F0, the energy it reflects, the lobe weights
      replaceAll('${ iorToF0Func }( 1.5 )', '${ iorToF0Func }( surf.coatIor )', 2);
      replaceOnce('surf.clearcoatRoughness, 1.5 )', 'surf.clearcoatRoughness, surf.coatIor )');
      replaceAll('${ CLEARCOAT_IOR }', 'surf.coatIor', 2);
      // coat colour and darkening: what lies below goes through the coat's colour
      replaceOnce(/\n(\t+)attenuation \*= 1\.0 - surf\.clearcoat \* clearcoatFresnelEnergySS;\n/, (m, tab) => `${m}${tab}// rindr-openpbr: what lies below goes through the coat's colour\n${tab}attenuation *= mix( vec3f( 1.0 ), surf.coatColor, surf.clearcoat );\n` + COAT_DARKENING(tab));
      // coat anisotropy (alpha along / across its tangent – pt-shading.js)
      replaceAll('vec2( clearcoatAlpha )', 'surf.coatAlpha', 3);
      // F82-tint: the model's conductorFresnel (pt-shading.js) gets the specular colour
      replaceOnce('${ this.conductorFresnel }( ctx.VdotH, surf.color, vec3f( 1.0 ) )', '${ this.conductorFresnel }( ctx.VdotH, surf.color, surf.specularColor )');
      // the coat lies over the base's relief (normal map: flakes, grain): whether it reflects is decided by its own
      // normal, not the base's – else a light below the tilted base normal switched the coat off and its samples there
      // were dropped; its half vector from its own view and light (the shared one is the refraction half vector for
      // directions below the base)
      replaceOnce('if ( NdotL > 0.0 && surf.clearcoat > 0.0 ) {', 'if ( surf.clearcoat > 0.0 ) {');
      replaceOnce('let Hc = normalize( toClearcoatMat * ctx.H );', 'let Hc = normalize( Vc + Lc );');
      replaceOnce(/\n(\t+)result \+= surf\.clearcoat \* clearcoatFresnel \* clearcoatSpecular;\n/, (m, tab) => `\n${tab}if ( Lc.z > 0.0 && NdotVc > 0.0 ) {\n\n${tab}\tresult += surf.clearcoat * clearcoatFresnel * clearcoatSpecular;\n\n${tab}}\n`);
      replaceOnce('let whClearcoat = normalize( toClearcoatMat * wh );', 'let whClearcoat = normalize( woClearcoat + wiClearcoat );');
      replaceOnce(/\n(\t+)var isDead = false;\n/, (m, tab) => `${m}${tab}var rindrCoatLobe = false;   // rindr-openpbr: a coat sample above the coat\n`);
      replaceOnce(/\n(\t+)wi = normalize\( surf\.normalInvBasis \* surf\.clearcoatBasis \* wiCoat \);\n/, (m, tab) => `${m}${tab}rindrCoatLobe = wiCoat.z > 0.0;\n`);
      replaceOnce('let invalid = isDead || ( ! isTransmissionLobe && wi.z <= 0.0 );', 'let invalid = isDead || ( ! isTransmissionLobe && ! rindrCoatLobe && wi.z <= 0.0 );');
      // bsdfEvalPdf multiplies the whole BSDF by the cosine to the base's normal – the coat's share needs its own (the
      // base's relief otherwise dimmed the coat at every tilted flake edge): pre-scaled by cos_coat / cos_base
      replaceOnce('let clearcoatSpecular = ${ this.specularBrdf }( Vc, Lc, Hc, surf.coatAlpha ) * clearcoatBoost;',
        'let clearcoatSpecular = ${ this.specularBrdf }( Vc, Lc, Hc, surf.coatAlpha ) * clearcoatBoost * ( max( Lc.z, 0.0 ) / max( abs( NdotL ), 1e-4 ) );');
      // the glass lobe's tint (evaluation and delta transmission)
      replaceAll(GLASS_TINT, RINDR_GLASS_TINT, 2);
      return { code, map: null };
    },
  };
}

// Fresnel at the shading normal (material switch `fresnelNormal`, notes/materials.md): a dielectric's gloss weighed by
// the exact dielectric Fresnel at the angle between view and shading normal, F(n·v), instead of Schlick per microfacet
// F(v·h), without the multiple scattering compensation; the layers below × (1 − F(n·v)) – the model of renderers that weigh reflection and diffuse
// that way (MAX studio files, notes/mesh-import.md). Metals and glass keep the library's. The field in the surface
// record is set in RINDR's getSurfaceRecord wrapper (pt-shading.js); the code only in kernels with RINDR's feature
// 'fresnel' (a material with the switch shown). Fails loudly if the library changed.
function fresnelNormalPatch() {
  return {
    name: 'rindr-fresnel-normal',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-fresnel-normal: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js')) {
        replaceOnce(/\n(\t)clearcoatRoughness: 'f32',\n/, (m, tab) => `${m}${tab}fresnelNormal: 'f32',   // rindr-fresnel-normal (pt-shading.js)\n`);
        return { code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/shadingModels/GLTFShadingModel.js')) return null;
      // (each line only in kernels with the feature – otherwise the library's, unchanged)
      const BOOST = 'let dielectricBoost = 1.0 + surf.f0 * ( 1.0 - energySS ) / energySS;';
      replaceOnce(BOOST, () => gate('fresnel', `let rindrFresnelNormal = surf.fresnelNormal > 0.5;   // rindr-fresnel-normal: F( n·v ), no multiple scattering compensation
					let dielectricBoost = select( 1.0 + surf.f0 * ( 1.0 - energySS ) / energySS, 1.0, rindrFresnelNormal );`, BOOST));
      const FR = 'let dielectricFr = ${ schlickFresnelVecFunc }( ctx.VdotH, dielectricF0, vec3f( 1.0 ) );';
      replaceOnce(FR, () => gate('fresnel', 'let dielectricFr = select( ${ schlickFresnelVecFunc }( ctx.VdotH, dielectricF0, vec3f( 1.0 ) ), min( ${ dielectricFresnelFunc }( saturate( NdotV ), surf.eta ) * surf.specularColor, vec3f( 1.0 ) ), rindrFresnelNormal );', FR));
      // metals: their (Schlick / F82) Fresnel at n·v instead of v·h, the multiple scattering compensation stays
      // (rindr-openpbr, earlier, gave it the specular colour as F82 tint)
      const METAL = 'var metallicReflectance = ${ this.conductorFresnel }( ctx.VdotH, surf.color, surf.specularColor );';
      replaceOnce(METAL, () => gate('fresnel', 'var metallicReflectance = ${ this.conductorFresnel }( select( ctx.VdotH, saturate( NdotV ), surf.fresnelNormal > 0.5 ), surf.color, surf.specularColor );', METAL));
      const ENERGY = 'let fresnelEnergySS = surf.specularIntensity * tintedEnergySS * dielectricBoost;';
      replaceOnce(ENERGY, () => gate('fresnel', 'let fresnelEnergySS = select( surf.specularIntensity * tintedEnergySS * dielectricBoost, surf.specularIntensity * dielectricFr, rindrFresnelNormal );', ENERGY));
      return { code: withRindrFeature(code), map: null };
    },
  };
}

// Opaque area lights (scene-lights.js `opaque`, notes/pathtracer.md "Opaque area lights"): the library's area
// lights are crossed by rays – what lies behind (the environment, other surfaces) still counts. An opaque one ends a
// ray at its front side like the light surface of a softbox: getLightHits stops at the nearest opaque light the ray
// meets from the front (alpha 2 – the path ends there, after its light), and the light samples' shadow test asks the
// same (a lamp between a point and the environment or another light shadows it; the sampled light itself ends the ray
// before its surface). Seen from behind they stay transparent, like lights invisible to the camera for camera rays.
// The flag rides in the light record's unused `decay` word (pt-shading.js LIGHT_OPAQUE_WORD); the code only in kernels
// with RINDR's feature 'lamps' (an opaque light shown – pathtracer.js). Fails loudly if the library changed.
const RECT_LIGHT_TYPE = 0, CIRC_LIGHT_TYPE = 1;   // the library's RECT_AREA_LIGHT_TYPE, CIRC_AREA_LIGHT_TYPE (lights.wgsl.js)
const LAMP_SHADOW_TEST = (tab, ray) => gate('lamps', `
${tab}if ( \${ getLightHitsFn }( ${ray}.origin, ${ray}.direction, 0.0, ${ray}.maxDist, vec3f( 0.0 ), 0.0, false, 1u ).a > 1.5 ) {

${tab}	return vec3f( 0.0 );

${tab}}`);
function opaqueLightsPatch() {
  return {
    name: 'rindr-opaque-lights',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-opaque-lights: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/LightsInfoNode.js')) {
        replaceOnce(/\n(\t+)var didHit = false;\n/, (m, tab) => `${m}${tab}` + gate('lamps', `// rindr-opaque-lights: the nearest opaque area light met from the front ends the ray
${tab}var rindrEnd = end;
${tab}var rindrBlocked = false;
${tab}for ( var i = 0u; i < \${ countNode }; i ++ ) {

${tab}	let rindrLight = \${ bufferNode }[ i ];
${tab}	if ( rindrLight.decay > 0.5 && ( rindrLight.lightType == ${RECT_LIGHT_TYPE} || rindrLight.lightType == ${CIRC_LIGHT_TYPE} ) && ! ( bounce == 0u && ! \${ this.isLightVisibleToCamera }( i ) ) ) {

${tab}		var rindrRec: \${ lightRecordStruct };
${tab}		if ( \${ this.intersectLightAtIndex }( origin, direction, i, &rindrRec ) && rindrRec.dist > start && rindrRec.dist < rindrEnd ) {

${tab}			rindrEnd = rindrRec.dist;
${tab}			rindrBlocked = true;

${tab}		}

${tab}	}

${tab}}
${tab}rindrEnd *= 1.0 + 1e-5;`) + '\n');
        replaceOnce('lightRec.dist > start && lightRec.dist < end )', () => gate('lamps', 'lightRec.dist > start && lightRec.dist < rindrEnd )', 'lightRec.dist > start && lightRec.dist < end )'));
        const RETURN = 'return vec4f( light, select( 0.0, 1.0, didHit ) );';
        replaceOnce(RETURN, () => gate('lamps', 'return vec4f( light, select( select( 0.0, 1.0, didHit ), 2.0, rindrBlocked ) );', RETURN));
        return { code: withRindrFeature(code), map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      // the path ends at an opaque light (its light is counted above)
      replaceOnce(/\n(\t+)cameraHitLight = cameraHitLight \|\| \( bounce == 0u && segmentLightHits\.a > 0\.0 \);\n/, (m, tab) => `${m}${tab}` + gate('lamps', `if ( segmentLightHits.a > 1.5 ) {

${tab}	break;

${tab}}`) + '\n');
      // the library's light sample: its shadow ray past an opaque light (RINDR's own shadow test: rindr-glass-shadow)
      replaceOnce(/\n(\t+)let occluded = \$\{ raycastShadowFn \}\( shadowRay, &shadowHit \);\n/, (m, tab) => `${m}${LAMP_SHADOW_TEST(tab, 'shadowRay')}\n`);
      return { code: withRindrFeature(code), map: null };
    },
  };
}

// Scattering media (OpenPBR transmission_scatter, accurate subsurface – materials/medium.js): the library's own random
// walk (KHR_materials_scatter fields, medium.wgsl.js) – no patch (notes/material-format.md "Scattering media").

// Refraction bounces (src/scripts/pt-motion.js): refractions up to PT_MOTION.glassBounces do not use up the bounce
// budget of the megakernel – glass gets its own limit (setting "Bounces refraction"); with the 3 bounces of the motion
// mode glass was black. three-gpu-pathtracer 0.0.29+ ends a path at newBounce >= maxBounces and lets the light sample
// know maxBounces (MIS: past the limit the light sample takes the full weight) – both get the glass budget too, else
// light past the plain limit would count twice (fails loudly if the library changed, check on every update).
const PT_MOTION_MODULE = fileURLToPath(new URL('./src/scripts/pt-motion.js', import.meta.url));
function glassBouncesPatch() {
  return {
    name: 'rindr-glass-bounces',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const once = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-glass-bounces: ${from} not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      // the budget raises the loop's limit (instead of `bounce --`: a mirror reflection then restarted at bounce 0 and
      // the environment it hit was drawn as the directly seen background – chrome turned black)
      once(/\n(\t+)for \( var bounce = 0u; bounce < maxBounces; bounce \+\+ \) \{/,
        (m, tab) => `\n${tab}var glassBounce = 0u;\n${tab}for ( var bounce = 0u; bounce < maxBounces + glassBounce; bounce ++ ) {`);
      // a refraction, any scatter at glass (also its reflections – total reflection inside counted as a bounce darkened
      // glass with few bounces) or – while orbiting – a smooth mirror reflection (chrome: mirror in mirror) within the
      // budget does not count; before the path's end test below
      once(/\n(\t+)bounceOrigin = \$\{ offsetRayOriginFunc \}\( vertexData\.position\.xyz, scatterRec\.direction, hit\.normal \);/,
        (m, tab) => `\n${tab}if ( ( scatterRec.isTransmissive || surface.transmission > 0.5 || ( \${ __PT_MOTION.mirrors } != 0u && surface.metalness > 0.9 && surface.roughness < 0.1 ) ) && glassBounce < \${ __PT_MOTION.glassBounces } ) {\n\n${tab}\tglassBounce ++;\n\n${tab}}\n` + m.slice(1));
      once('isTerminated = isTerminated || newBounce >= maxBounces;', () => 'isTerminated = isTerminated || newBounce >= maxBounces + glassBounce;');
      once('throughputColor, bounce, maxBounces );', () => 'throughputColor, bounce, maxBounces + glassBounce );');
      return { code: `import { PT_MOTION as __PT_MOTION } from ${JSON.stringify(PT_MOTION_MODULE)};\n` + code, map: null };
    },
  };
}

// Camera ray jitter while orbiting (src/scripts/pt-motion.js, motion-upscale.js): the point within the pixel is one
// known offset per frame for all pixels instead of a random one per pixel – the upscaler with history places each
// sample where it was traced (fails loudly if the library changed – check on every update)
function motionJitterPatch() {
  return {
    name: 'rindr-motion-jitter',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')
        && !file.endsWith('three-gpu-pathtracer/src/webgpu/compute/wavefront/CameraRayKernel.js')) return null;
      // (three-gpu-pathtracer 0.0.29+: the camera ray takes the pixel and the point within it, 0…1 per axis)
      const from = '${ getCameraRayFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &ray )';
      if (code.split(from).length !== 2) this.error(`rindr-motion-jitter: ray jitter not found exactly once in ${file.split('/').pop()} (three-gpu-pathtracer changed?)`);
      code = code.replace(from, () => '${ getCameraRayFn }( indexUV, select( ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), ${ __PT_JITTER.jitter }, ${ __PT_JITTER.fixedJitter } != 0u ), vec2f( targetDimensions ), &ray )');
      return { code: `import { PT_MOTION as __PT_JITTER } from ${JSON.stringify(PT_MOTION_MODULE)};\n` + code, map: null };
    },
  };
}

// Glass shadows (src/scripts/glass-shadow.js – fails loudly if the library changed, check on every update):
// - the light samples' shadow test GLASS_SHADOW_TEST: next event estimation (the library's getLightContribution call
//   inlined – light through glass with the full MIS weight, skipped occlusion 1), and the //@glass-shadow markers of
//   other patches (origin | direction | light distance | normal | primary: shadow catcher, traced Gaussians, the volume
//   walk) – all inserted before this plugin; the traced Gaussians' transmittance on top
// - caustic paths (a refraction after a rough bounce – gsRough / gsCaustic): their environment, the lights they cross
//   and the emission they hit count nothing while glass shadows are on (the light samples through glass bring it)
// - caustics (caustics.js, mode 2): light samples of what the photons bring (lamps, the HDRI, glowing meshes while they
//   send photons) through glass – on surfaces – and off a mirror reached after a rough bounce → 0
// Kernel features: the inlined light sample with glass, traced Gaussians or caustics, else the library's call.
const GLASS_SHADOW_MODULE = fileURLToPath(new URL('./src/scripts/glass-shadow.js', import.meta.url));
// light samples in a scattering medium: every one of the first events of a path, then by chance (see below)
const MEDIUM_LIGHT_EVENTS = '8.0';
const CAUSTICS_MODULE = fileURLToPath(new URL('./src/scripts/caustics.js', import.meta.url));
function glassShadowPatch() {
  return {
    name: 'rindr-glass-shadow',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const once = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-glass-shadow: ${from} not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      // the path's wavelength exists only with the library's transmission code
      const wavelength = "${ __libFeature( 'TRANSMISSION', 'dispersionWavelength', '0.0' ) }";
      // the shadow test → gsShadow (light let through), gsGlass (through glass), gsLight.a (skipped occlusion)
      const test = (tab, { origin, dir, dist, normal, primary, stack }) => `var gsGlass = false;
${tab}let gsLight = \${ __GS_TEST }( ${origin}, ${normal}, ${dir}, ${dist}, ${stack}, ${primary}, ${wavelength}, &gsGlass );
${tab}var gsShadow = gsLight.rgb;
${tab}` + gate('lamps', `// an opaque area light on the way (rindr-opaque-lights)
${tab}{

${tab}	var lsRay: \${ rayStruct };
${tab}	\${ getShadowRayFn }( ${origin}, ${normal}, ${dir}, ${dist}, &lsRay );
${tab}	if ( \${ getLightHitsFn }( lsRay.origin, lsRay.direction, 0.0, lsRay.maxDist, vec3f( 0.0 ), 0.0, false, 1u ).a > 1.5 ) {

${tab}		gsShadow = vec3f( 0.0 );

${tab}	}

${tab}}
`) + gate('gaussians', `
${tab}// traced Gaussian splats (gaussian-pt.js): the light passing them on the way
${tab}if ( \${ __GX.on } > 0.5 && any( gsShadow > vec3f( 0.0 ) ) ) {

${tab}	var gsRay: \${ rayStruct };
${tab}	\${ getShadowRayFn }( ${origin}, ${normal}, ${dir}, ${dist}, &gsRay );
${tab}	gsShadow *= \${ __GX.transmittance }( gsRay.origin, gsRay.direction, gsRay.maxDist, u32( \${ rand1 }( 214u ) * 4294967040.0 ) );

${tab}}
`) + '\n';
      // markers of other patches
      const markers = /\n(\t*)\/\/@glass-shadow ([^\n]+)/g;
      if ((code.match(markers) || []).length !== 3) this.error('rindr-glass-shadow: expected 3 //@glass-shadow markers in PathTracerMegaKernel.js (shadow catcher, traced Gaussians, volume walk)');
      code = code.replace(markers, (_, tab, args) => {
        const [origin, dir, dist, normal, primary] = args.split('|').map(a => a.trim());
        return `\n${tab}` + test(tab, { origin, dir, dist, normal, primary, stack: '${ getEmptyMediumStackFn }()' });
      });
      // next event estimation: the library's call inlined with our test (also in the kernel with the light passes: their
      // shadow pass needs the light let through – rindr-light-passes)
      let maxBouncesExpr = 'maxBounces';
      once(/\n(\t+)let directLight = \$\{ getLightContributionFn \}\( lightRec, lightEvalColor, lightEvalPdf, shadowHitPoint, shadowHitNormal, shadowStack, throughputColor, bounce, ([^\n]+) \);/,
        (m, tab, maxBounces) => (maxBouncesExpr = maxBounces, `\n${tab}`) + gate('glass,gaussians,caustics,volume,passes', `var directLight = vec3f( 0.0 );
${tab}if ( lightEvalPdf > 0.0 ) {

${tab}	// RINDR glass shadows (glass-shadow.js): the light through glass, with the full MIS weight (its bsdf-sampled
${tab}	// counterpart is a caustic path, not counted)
${tab}	` + test(`${tab}\t`, { origin: 'shadowHitPoint', dir: 'lightRec.direction', dist: 'lightRec.dist', normal: 'shadowHitNormal', primary: 'bounce == 0u', stack: 'shadowStack' })
          + gate('caustics', `${tab}	// caustics (caustics.js): the light the photons bring – lamps, the environment / glowing meshes while they send photons
${tab}	if ( ( ( gsGlass && gsNeeSurface ) || gsNeeMirror ) && ( \${ __CA_COV }( lightRec.lightType < 5, lightRec.lightType == 5 ) || ( lightRec.lightType == 6 && \${ __CA_EMI }() ) ) ) {

${tab}		gsShadow = vec3f( 0.0 );

${tab}	}
`) + `${tab}	if ( any( gsShadow > vec3f( 0.0 ) ) ) {

${tab}		directLight = \${ getDirectLightFn }(
${tab}			lightRec.pdf, lightRec.emission, lightRec.lightType, lightEvalColor, lightEvalPdf,
${tab}			gsShadow, select( gsLight.a, 1.0, gsGlass ), throughputColor, bounce + 1u, ${maxBounces},
${tab}		);

${tab}	}

${tab}}`, m.slice(1 + tab.length)));
      // path flags: a rough bounce so far, a caustic path (glass after a rough bounce); the vertex's light samples for the
      // caustics (set in the hit block, read after it)
      once(/\n(\t+)var alphaDepth = 0u;/, (m, tab) => `${m}\n${tab}var gsRough = false;\n${tab}var gsCaustic = false;`);
      once(/\n(\t+)var emission = vec3f\( 0\.0 \);/, (m, tab) => `${m}\n${tab}var gsNeeSurface = false;\n${tab}var gsNeeMirror = false;`);
      const drop = '( gsCaustic && ${ __GS.mode } != 0u )';   // transparent (1) and caustics (2)
      once(/\n(\t+)emission = surface\.emission \* emissionWeight;/, (_, tab) => `\n${tab}emission = select( surface.emission * emissionWeight, vec3f( 0.0 ), ${drop} );`
        + gate('caustics', `
${tab}gsNeeSurface = surface.transmission <= 0.5;
${tab}gsNeeMirror = gsRough && \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, materialInfo.matte != 0 );`));
      // caustic paths: a refraction after a rough bounce (low pdf, not transmissive); with caustics also a reflection
      // off a mirror (caustics.js causticMirror – the photons reflect there; checked first: a slightly rough mirror's own
      // sample is no rough bounce) and a smooth reflection off glass (the photons reflect there by Fresnel)
      once(/\n(\t+)minPdf = min\( minPdf, scatterRec\.pdf \);/, (m, tab) => `${m}\n\n${tab}`
        + gate('caustics', `if ( \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, materialInfo.matte != 0 ) ) {\n\n${tab}\tgsCaustic = gsCaustic || gsRough;\n\n${tab}} else if ( \${ __CA_ON }() && gsRough && materialInfo.transmission > 0.5 && ! scatterRec.isTransmissive && scatterRec.pdf >= 4.0 ) {\n\n${tab}\tgsCaustic = true;\n\n${tab}} else `)
        + `if ( ! scatterRec.isTransmissive && scatterRec.pdf < 4.0 ) {\n\n${tab}\tgsRough = true;\n${tab}\tgsCaustic = false;\n\n${tab}} else if ( scatterRec.isTransmissive && gsRough ) {\n\n${tab}\tgsCaustic = true;\n\n${tab}}`);
      once('let environmentLight = ${ clampPathContributionFunc }( environment, bounce );',
        () => `let environmentLight = select( \${ clampPathContributionFunc }( environment, bounce ), vec3f( 0.0 ), ${drop} );`);
      once('lightHitColor += segmentLightHits.rgb;', () => `lightHitColor += select( segmentLightHits.rgb, vec3f( 0.0 ), ${drop} );`);
      // scattering media (the library's subsurface walk – milk glass, accurate subsurface; materials/medium.js): the
      // library takes no light sample in the walk – light reached the scatter points only through escaping paths, which
      // never find a directional light through a smooth face (jelly, milk: the glow under the lights was missing). Here
      // one per scatter event as before the update: a light or the environment (sampleLight), the phase function, the
      // shadow test straight through the face (Fresnel, the medium's extinction up to it – the stack with the medium in
      // it, glass-shadow.js: × η² cos θ out / cos θ in at the exit face), full weight. Its bsdf-sampled counterpart (a
      // scattered path leaving the medium and hitting a light) is a caustic path then – the scatter counts as a rough
      // bounce (gsRough) – and the exit face takes no light sample after a scatter (it would count the same light again).
      // Glass shadows opaque: the library's test stops at the face – no light sample, the paths find the light (unbiased).
      // Cost: a shadow test per event made dense media (milk: hundreds of events per walk, the library caps at 256, no
      // roulette) ~10× slower – the first MEDIUM_LIGHT_EVENTS events of a path always, later ones by chance K / n,
      // weighted 1 / chance (unbiased; most of the direct light enters near the entry point).
      once(/\n(\t+)var cameraStack = /, (m, tab) => `\n${tab}var mdMaterial = 0u;   // the material of the subsurface walk (its light samples)` + m);
      once(/\n(\t+)medium = \$\{ getSubsurfaceMediumFn \}\( objectInfo\.materialIndex \);\n/, (m, tab) => `${m}${tab}mdMaterial = objectInfo.materialIndex;\n`);
      once(/\n(\t+)var stepWeight = vec3f\( 0\.0 \);\n/, (m, tab) => `${m}${tab}let mdDir = traceRay.direction;\n`);
      once(/\n(\t+)mediumScattered = true;\n(\t+)isFullyTransmissive = false;\n/, (m, tab) => m + `${tab}gsRough = true;
${tab}gsCaustic = false;
${tab}` + gate('glass', `let mdChance = min( 1.0, ${MEDIUM_LIGHT_EVENTS} / f32( max( subsurfaceBounces, 1u ) ) );
${tab}if ( misEnabled != 0u && \${ rand1 }( \${ RNG_INDEX_RUSSIAN_ROULETTE } ) < mdChance ) {

${tab}	let mdLight = \${ sampleLightFn }( traceRay.origin, \${ rand4 }( \${ RNG_INDEX_DIRECT_LIGHT_SAMPLE } ) );
${tab}	if ( mdLight.pdf > 0.0 ) {

${tab}		var mdStack = medium.stack;
${tab}		for ( var mdI = 0u; mdI < 4u; mdI ++ ) {

${tab}			if ( mdStack.ids[ mdI ] == 0xffffffffu ) {

${tab}				mdStack.ids[ mdI ] = mdMaterial;
${tab}				break;

${tab}			}

${tab}		}
${tab}		` + test(`${tab}\t\t`, { origin: 'traceRay.origin', dir: 'mdLight.direction', dist: 'mdLight.dist', normal: 'mdLight.direction', primary: 'false', stack: 'mdStack' })
        + `${tab}		if ( any( gsShadow > vec3f( 0.0 ) ) ) {

${tab}			let mdPhase = \${ henyeyGreensteinPdfFn }( dot( mdDir, mdLight.direction ), medium.anisotropy );
${tab}			resultColor += vec4f( \${ getDirectLightFn }(
${tab}				mdLight.pdf, mdLight.emission, mdLight.lightType, vec3f( mdPhase ), mdPhase,
${tab}				gsShadow, 1.0, throughputColor, bounce + 1u, ${maxBouncesExpr},
${tab}			) / mdChance, 0.0 );

${tab}		}

${tab}	}

${tab}}
`));
      // after a scatter: no light sample on the exit face (glass shadows on – the events' samples brought that light)
      once(/\n(\t+)if \( isShadowHidden && dot\( lightRec\.direction, hit\.normal \) < 0\.0 \) \{\n/, (m, tab) => `\n${tab}if ( mediumScattered && \${ __GS.mode } != 0u && hit.side < 0.0 && objectInfo.materialIndex == mdMaterial ) {\n\n${tab}\tlightRec.pdf = 0.0;\n\n${tab}}\n` + m.slice(1));
      // __GX (traced Gaussians) is imported by rindr-gaussians, which runs before
      return {
        code: withRindrFeature(`import { GLASS_SHADOW as __GS, GLASS_SHADOW_TEST as __GS_TEST } from ${JSON.stringify(GLASS_SHADOW_MODULE)};\n`
          + `import { libFeature as __libFeature } from ${JSON.stringify(KERNEL_FEATURE_TAG_MODULE)};\n`
          + `import { CAUSTICS_IRRADIANCE as __CA_IRR, CAUSTICS_COVERS as __CA_COV, CAUSTICS_MIRROR as __CA_MIR, CAUSTICS_EMITTER as __CA_EMI, CAUSTICS_ACTIVE as __CA_ON } from ${JSON.stringify(CAUSTICS_MODULE)};\n` + code),
        map: null,
      };
    },
  };
}

// Caustics (src/scripts/caustics.js, photons: caustics-kernel.js – fails loudly if the library changed): where a path
// hits a surface (not glass, not a mirror, not the shadow catcher – that one in shadow-catcher.patch.wgsl) the
// irradiance of the photons there, through the surface's BSDF towards its normal. The light of the lamps, the HDRI and
// the glowing meshes through glass / off mirrors is not counted by the path tracer then (rindr-glass-shadow). Kernel
// feature 'caustics' (glass or mirrors + caustics mode). Runs after rindr-glass-shadow (its emission line and import).
function causticsPatch() {
  return {
    name: 'rindr-caustics',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const from = /\n(\t+)emission = select\( surface\.emission \* emissionWeight, vec3f\( 0\.0 \), [^;\n]+\);/;
      if ((code.match(new RegExp(from.source, 'g')) || []).length !== 1) this.error('rindr-caustics: emission line of rindr-glass-shadow not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      code = code.replace(from, (m, tab) => m + gate('caustics', `
${tab}// RINDR caustics (caustics.js): the photons' irradiance here (cell by the geometric normal – the photons' side),
${tab}// through the BSDF towards the shading normal
${tab}if ( materialInfo.matte == 0 && surface.transmission <= 0.5 && ! \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, false ) ) {

${tab}\tlet caE = \${ __CA_IRR }( vertexData.position.xyz, hit.normal, \${ rand2 }( 233u ) );
${tab}\tif ( any( caE > vec3f( 0.0 ) ) ) {

${tab}\t\tlet caEval = \${ bsdfEvalPdfFn }( hit, surface, view, surface.normal );
${tab}\t\tresultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * caEval.color * caE, bounce + 1u ), 0.0 );

${tab}\t}

${tab}}`));
      return { code, map: null };
    },
  };
}

// Light passes (src/scripts/light-passes.js – fails loudly if the library changed, check on every update): every
// contribution to a sample also goes into the pass of its source (light slot, environment, background, emission) and of
// its kind (diffuse, reflection, refraction after the first scatter – before it: emission / background seen directly),
// plus the shadow pass. Only in the kernel built with RINDR's kernel feature 'passes' (gate(); pathtracer.js
// _usePassKernel – the normal kernel stays as it is). Everything per pixel in the bucket buffer (light-passes.js). Runs
// last: after rindr-nan-guard (the passes see the sample before the guard replaces it).
// - GLTFShadingModel: bsdfEval adds each lobe's value to a private variable (lpLobes – diffuse, reflection, refraction),
//   delta transmission sets refraction; read right after bsdfEvalPdf / bsdfSample (the hair model: curves/hair-bsdf.js)
// - LightsInfoNode: sampleLight notes the pass of the light it picked, getLightHits the hits per light slot (private)
// - megakernel: lpOn / lpB (this pixel in the bucket buffer), lpSplit (the path has scattered: its kind weights are stored)
const LIGHT_PASSES_MODULE = fileURLToPath(new URL('./src/scripts/light-passes.js', import.meta.url));
// pass indices as in light-passes.js (PASS)
const LP = { ENV: 4, BG: 5, EMISSION: 6, DIFFUSE: 7, DIRECT_EMISSION: 10, DIRECT_BG: 11, SHADOW: 12, TRANSPARENCY: 13, SLOTS: 4 };
// the share of the background a contribution of it carries (transparency pass – alpha = 1 − the sum)
const lpT = (tab, value) => gate('passes', `
${tab}if ( lpOn ) {

${tab}	\${ __LP_ADD }( lpB, ${LP.TRANSPARENCY}u, ${value} );

${tab}}`);
const LP_MIRROR_T = '\${ __LP_GET3 }( lpB, \${ __LP.SLOT.MT }u )';
// one-hot kind weights (diffuse, reflection, refraction)
const lpKind = k => `array<vec3f, 3>( ${[0, 1, 2].map(i => `vec3f( ${i === k ? 1 : 0}.0 )`).join(', ')} )`;
const LP_LAST_LOBES = '\${ __LP_RATIO }( \${ __LP_LOBES }() )';
const lpW = slot => `\${ __LP_GETW }( lpB, \${ __LP.SLOT.${slot} }u )`;
const lpSetW = (slot, w) => `\${ __LP_SETW }( lpB, \${ __LP.SLOT.${slot} }u, ${w} );`;
// add `value` (vec3f expression, evaluated once) to pass `src` and to the kinds: the path's weights after its first scatter,
// before it the pass `direct` or the weights `directW`; mirror: the weights of the ground reflection counted ahead
function lpAdd(tab, src, value, { direct = null, directW = null, sign = '', mirror = false } = {}) {
  const otherwise = direct !== null ? `\${ __LP_ADD }( lpB, ${direct}u, lpC );` : `\${ __LP_KINDS }( lpB, ${directW}, lpC );`;
  const kinds = mirror ? `${tab}\t\${ __LP_KINDS }( lpB, ${lpW('MW')}, lpC );`
    : `${tab}\tif ( lpSplit ) {

${tab}\t\t\${ __LP_KINDS }( lpB, ${lpW('W')}, lpC );

${tab}\t} else {

${tab}\t\t${otherwise}

${tab}\t}`;
  return gate('passes', `
${tab}if ( lpOn ) {

${tab}\tlet lpC = ${sign}( ${value} );
${tab}\t\${ __LP_ADD }( lpB, ${src}, lpC );
${kinds}

${tab}}`);
}
const lpClear = tab => gate('passes', `
${tab}if ( lpOn ) {

${tab}\t\${ __LP_CLEAR }( lpB );

${tab}}`);
// the first scatter of the path: its kind from now on
const lpClassify = (tab, weights) => gate('passes', `
${tab}if ( lpOn && ! lpSplit ) {

${tab}\t${lpSetW('W', weights)}
${tab}\tlpSplit = true;

${tab}}`);
// the light hits of the last getLightHits, per light slot (cond: WGSL condition – they count)
const lpHits = (tab, cond = 'true') => gate('passes', `
${tab}if ( lpOn && ${cond} ) {

${tab}\tfor ( var lpI = 0u; lpI < ${LP.SLOTS}u; lpI ++ ) {
${lpAdd(`${tab}\t\t`, 'lpI', '${ __LP_HITS }( lpI )', { direct: LP.DIRECT_EMISSION })}

${tab}\t}

${tab}}`);
function lightPassesPatch() {
  return {
    name: 'rindr-light-passes',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceN = (from, to, n = 1) => {
        const count = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (count !== n) this.error(`rindr-light-passes: ${from} found ${count}× instead of ${n}× in ${name} (three-gpu-pathtracer or another patch changed?)`);
        code = typeof from === 'string' ? code.split(from).join(typeof to === 'function' ? to(from) : to) : code.replace(new RegExp(from.source, n > 1 ? 'g' : ''), to);
      };
      const head = names => `import { ${names} } from ${JSON.stringify(LIGHT_PASSES_MODULE)};\n`;
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/shadingModels/GLTFShadingModel.js')) {
        // bsdfEval: the lobes by kind as well – only in the kernel with the passes (the private variable costs nothing
        // in the normal one)
        replaceN(/\n(\t+)var attenuation = vec3f\( 1\.0 \);\n/, (m, tab) => `${m}${tab}` + gate('passes', '${ __LP_LOBES_CLEAR }();') + '\n');
        const lobe = (statement, k) => replaceN(statement, () => `{ let lpE = ${statement.slice('result += '.length, -1)}; result += lpE; `
          + gate('passes', `\${ __LP_LOBE }( ${k}u, lpE );`) + ' }');
        lobe('result += surf.clearcoat * clearcoatFresnel * clearcoatSpecular;', 1);
        lobe('result += attenuation * surf.sheen * ${ sheenColorFunc }( ctx.V, ctx.L, ctx.H, surf );', 0);
        lobe('result += ( 1.0 - surf.metalness ) * surf.transmission * refraction * transmissionTint;', 2);   // tint: rindr-openpbr (transmissionTint) + √colour per crossing
        lobe('result += attenuation * ( 1.0 - surf.metalness ) * surf.transmission * reflection;', 1);
        lobe('result += attenuation * mix( ( 1.0 - surf.transmission ) * dielectric, metallic, surf.metalness );', 1);
        lobe('result += attenuation * diffuse;', 0);
        // delta transmission (matched IOR) evaluates nothing: all refraction
        replaceN('deltaTransmittance * ${ SINGULAR_EVENT_SCALE };', m => `${m} ` + gate('passes', '${ __LP_LOBES_CLEAR }(); ${ __LP_LOBE }( 2u, vec3f( 1.0 ) );'));
        return { code: head('LP_LOBES_CLEAR_WGSL as __LP_LOBES_CLEAR, LP_LOBE_WGSL as __LP_LOBE') + withRindrFeature(code), map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/LightsInfoNode.js')) {
        // the light sampleLight picked (its pass), the hits of getLightHits per light
        replaceN(/\n(\t+)let lightIndex = \$\{ this\.selectLight \}\( position, random\.x, &selectionPdf \);\n/, (m, tab) => `${m}${tab}`
          + gate('passes', '${ __LP_SET_LIGHT }( lightIndex, ${ countNode } );') + '\n');
        replaceN(/\n(\t+)var light = vec3f\( 0\.0 \);\n/, (m, tab) => `${m}${tab}` + gate('passes', '${ __LP_HITS_CLEAR }();') + '\n');
        replaceN(/\n(\t+)light \+= (\$\{ clampPathContributionFunc \}\( lightRec\.emission \* throughput \* misWeight, bounce \));/, (_, tab, value) => `
${tab}let lpHitLight = ${value};
${tab}light += lpHitLight;
${tab}` + gate('passes', '${ __LP_HIT }( i, lpHitLight );'));
        return { code: head('LP_SET_LIGHT_WGSL as __LP_SET_LIGHT, LP_HITS_CLEAR_WGSL as __LP_HITS_CLEAR, LP_HIT_WGSL as __LP_HIT') + withRindrFeature(code), map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      // the pixel's block; this sample's passes from 0
      replaceN(/\n(\t+)var resultColor = vec4f\( 0, 0, 0, 1 \);\n/, (m, tab) => `${m}${tab}` + gate('passes', `
${tab}// RINDR light passes (light-passes.js): this pixel's block of the bucket buffer
${tab}let lpPixel = ( targetDimensions.y - 1u - indexUV.y ) * targetDimensions.x + indexUV.x;
${tab}let lpOn = \${ __LP.enabled } != 0u && lpPixel < \${ __LP.capacity };
${tab}let lpB = lpPixel;
${tab}var lpSplit = false;   // the path has scattered: its kind weights (slot W) split what follows`) + lpClear(tab) + '\n');
      // the kind weights of the vertex: toward its light sample and the direction sampled (the lobes of their evaluation)
      replaceN(/\n(\t+)var keepsScatterPdf = false;\n/, (m, tab) => `${m}${tab}` + gate('passes', `var lpLightW = ${lpKind(0)};
${tab}var lpScatterW = ${lpKind(0)};`) + '\n');
      replaceN(/\n(\t+)let evalRec = \$\{ bsdfEvalPdfFn \}\( hit, surface, view, lightRec\.direction \);\n/, (m, tab) => `${m}${tab}` + gate('passes', `lpLightW = ${LP_LAST_LOBES};`) + '\n');
      replaceN(/\n(\t+)scatterRec = \$\{ bsdfSampleFn \}\( hit, surface, view \);\n/, (m, tab) => `${m}${tab}` + gate('passes', `lpScatterW = ${LP_LAST_LOBES};`) + '\n');
      replaceN(/\n(\t+)throughputColor \*= scatterRec\.color \/ scatterRec\.pdf;/, (m, tab) => `${m}${lpClassify(tab, 'lpScatterW')}`);
      // shadow catcher: ground reflection counted ahead / taken back, the ground, its mirror and bounce rays
      replaceN(/\n(\t+)resultColor -= vec4f\( scMirrorBg, 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, '${ __LP_MSRC }( lpB )', 'scMirrorBg', { sign: '-', mirror: true })}${lpT(tab, `- ${LP_MIRROR_T}`)}`);
      replaceN(/(scMirrorBg = scBase \* scSurf\.x \* scScale;\n)(\t+)(resultColor \+= vec4f\( scMirrorBg, 0\.0 \);)/, (m, before, tab, add) => `${before}${tab}` + gate('passes', `if ( lpOn ) {

${tab}\t\${ __LP_SETMSRC }( lpB, select( ${LP.ENV}u, ${LP.BG}u, bounce == 0u ) );
${tab}\t\${ __LP_SET3 }( lpB, \${ __LP.SLOT.MT }u, select( vec3f( 0.0 ), scShadow * scSurf.z * scSurf.x * scScale, bounce == 0u ) );
${tab}\tif ( lpSplit ) {

${tab}\t\t${lpSetW('MW', lpW('W'))}

${tab}\t} else {

${tab}\t\t${lpSetW('MW', lpKind(1))}

${tab}\t}

${tab}}`) + `
${tab}${add}${lpAdd(tab, '${ __LP_MSRC }( lpB )', 'scMirrorBg', { mirror: true })}${lpT(tab, LP_MIRROR_T)}`);
      // the volume walk passed a box only: the ground reflection counted again
      replaceN(/(if \( scMirrorTaken \) \{\n\n)(\t+)(resultColor \+= vec4f\( scMirrorBg, 0\.0 \);)/, (m, before, tab, add) => `${before}${tab}${add}${lpAdd(tab, '${ __LP_MSRC }( lpB )', 'scMirrorBg', { mirror: true })}${lpT(tab, LP_MIRROR_T)}`);
      // camera ray on the ground: added to what lies in front (traced Gaussians, volumes – × throughput), the passes too
      replaceN(/\n(\t+)resultColor = vec4f\( resultColor\.rgb \+ scBase \* \( 1\.0 - scSurf\.x \), 1\.0 \);/, (m, tab) => `${m}${lpAdd(tab, `${LP.BG}u`, 'scBase * ( 1.0 - scSurf.x )', { direct: LP.DIRECT_BG })}
${tab}` + gate('passes', `if ( lpOn ) {

${tab}\t\${ __LP_ADD }( lpB, ${LP.SHADOW}u, scBg.rgb * scSurf.z * ( 1.0 - scSurf.x ) * max( vec3f( 1.0 ) - scShadow, vec3f( 0.0 ) ) * throughputColor );

${tab}}`) + lpT(tab, 'scShadow * scSurf.z * ( 1.0 - scSurf.x ) * throughputColor'));
      replaceN(/\n(\t+)resultColor \+= vec4f\( scBase \* \( 1\.0 - scSurf\.x \), 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, `${LP.ENV}u`, 'scBase * ( 1.0 - scSurf.x )', { direct: LP.DIRECT_BG })}`);
      replaceN(/\n(\t+)throughputColor \*= scSurf\.x \* scScale;/, (m, tab) => `${m}${lpClassify(tab, lpKind(1))}`);
      replaceN(/\n(\t+)throughputColor \*= scAlbedo \* [^\n]*/, (m, tab) => `${m}${lpClassify(tab, lpKind(0))}`);
      // volumes: a scattering event is a diffuse first scatter (the subsurface walk: the path entered by refraction –
      // only a camera inside the medium starts with it); baked splat colour and glow count as emission
      replaceN(/\n(\t+)vmScattered = true;/, (m, tab) => `${m}${lpClassify(tab, lpKind(0))}`);
      replaceN(/\n(\t+)mediumScattered = true;/, (m, tab) => `${m}${lpClassify(tab, lpKind(2))}`);
      const wrap = (line, src, options) => replaceN(new RegExp(`\\n(\\t+)${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), (m, tab) => {
        const value = line.slice('resultColor += vec4f( '.length, -', 0.0 );'.length);
        return `\n${tab}{\n\n${tab}\tlet lpV = ${value};\n${tab}\tresultColor += vec4f( lpV, 0.0 );${lpAdd(`${tab}\t`, src, 'lpV', options)}\n\n${tab}}`;
      });
      const emission = { direct: LP.DIRECT_EMISSION };
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __VOL.gridEmit }( vmGs, vmPos ), bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * vmSc, bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __SPLAT.glow }, bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * gxSeg.rgb, bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * gxCaught, bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __GX.glow }, bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * emission, bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * mbGlow * ( 1.0 - mbFresnel ), bounce ), 0.0 );', `${LP.EMISSION}u`, emission);
      // light samples of the walks, the relit Gaussians and the surfaces: the pass of the light sampleLight picked (read
      // right away – nothing between calls it again); kinds: the medium's light sample as refraction (the path entered it
      // through a surface), volumes and Gaussians diffuse, a surface by the lobes toward the light
      const light = '${ __LP_LIGHT }()';
      replaceN(/\n(\t+)resultColor \+= vec4f\( (\$\{ getDirectLightFn \}\(\n\t+mdLight\.pdf[\s\S]*?\n\t+\) \/ mdChance), 0\.0 \);/, (_, tab, value) => `
${tab}{

${tab}\tlet lpV = ${value};
${tab}\tresultColor += vec4f( lpV, 0.0 );${lpAdd(`${tab}\t`, light, 'lpV', { directW: lpKind(2) })}

${tab}}`);
      replaceN(/\n(\t+)resultColor \+= vec4f\( (\$\{ getDirectLightFn \}\(\n\t+vmLight\.pdf[\s\S]*?\n\t+\)), 0\.0 \);/, (_, tab, value) => `
${tab}{

${tab}\tlet lpV = ${value};
${tab}\tresultColor += vec4f( lpV, 0.0 );${lpAdd(`${tab}\t`, light, 'lpV', { direct: LP.DIFFUSE })}

${tab}}`);
      replaceN(/\n(\t+)resultColor \+= vec4f\( gxDirect, 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, light, 'gxDirect', { direct: LP.DIFFUSE })}`);
      replaceN(/\n(\t+)let gxWo = - ray\.direction;/, (m, tab) => `${m}${lpClassify(tab, lpKind(0))}`);
      replaceN(/\n(\t+)resultColor \+= vec4f\( directLight, 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, light, 'directLight', { directW: 'lpLightW' })}`);
      // the light lost to the shadow at the first surface (light sampling alone, no MIS: an estimate of the occluded
      // direct light by itself) – the kernel with the passes always takes the glass shadow test (rindr-glass-shadow)
      replaceN(/(\t+)if \( any\( gsShadow > vec3f\( 0\.0 \) \) \) \{(\n\n\t+directLight = \$\{ getDirectLightFn \}\()/, (m, tab, rest) => `${tab}` + gate('passes', `if ( lpOn && ! lpSplit ) {

${tab}\t\${ __LP_ADD }( lpB, ${LP.SHADOW}u, \${ clampPathContributionFunc }( throughputColor * lightRec.emission * lightEvalColor * max( vec3f( 1.0 ) - gsShadow, vec3f( 0.0 ) ) / lightRec.pdf, bounce + 1u ) );

${tab}}`) + `
${tab}if ( any( gsShadow > vec3f( 0.0 ) ) ) {${rest}`);
      // lights hit (per light slot): the Gaussians' segments and each segment of the path – not where the glass shadows
      // drop them (caustic paths)
      replaceN(/\n(\t+)lightHitColor \+= ([^\n]+);/, (m, tab, value) => m + (value.startsWith('select(') ? lpHits(tab, '! ( gsCaustic && ${ __GS.mode } != 0u )') : lpHits(tab)), 3);
      // environment after a bounce, background (camera ray, through glass, through traced Gaussians)
      replaceN(/\n(\t+)resultColor \+= vec4f\( environmentLight, 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, `${LP.ENV}u`, 'environmentLight', { direct: LP.DIRECT_BG })}`);
      replaceN('resultColor = vec4f( background, bg.a );', m => `${lpClear('')}${m}${lpAdd('', `${LP.BG}u`, 'background', { direct: LP.DIRECT_BG })}${lpT('', 'vec3f( bg.a )')}`, 2);
      replaceN(/\n(\t+)let gxBg = background \* throughputColor;\n/, (m, tab) => `${m}${lpAdd(tab, `${LP.BG}u`, 'gxBg', { direct: LP.DIRECT_BG })}${lpT(tab, 'vec3f( bg.a ) * throughputColor')}\n`);
      replaceN(/\n(\t+)resultColor = vec4f\(\n\t+resultColor\.rgb \+ background,\n[^\n]+\n\t+\);/, (m, tab) => `${m}${lpAdd(tab, `${LP.BG}u`, 'background', { direct: LP.DIRECT_BG })}${lpT(tab, 'select( bg.a, 0.0, transmissiveBackground == ${ TRANSMISSIVE_BACKGROUND_ENVIRONMENT }u ) * misWeight * throughputColor')}`, 3);
      // the sample into the sums (before the NaN guard replaces an invalid one)
      replaceN(/\n(\t+)\/\/ RINDR NaN guard /, (m, tab) => `
${tab}` + gate('passes', `// RINDR light passes (light-passes.js): this sample into the sums
${tab}if ( lpOn ) {

${tab}\t\${ __LP_END }( lpB, resultColor.a, f32( sampleCount ), any( ( bitcast<vec4u>( resultColor ) & vec4u( 0x7f800000u ) ) == vec4u( 0x7f800000u ) ) );

${tab}}`) + m);
      return {
        code: head('LIGHT_PASSES as __LP, LOBE_RATIO_WGSL as __LP_RATIO, LP_ADD_WGSL as __LP_ADD, LP_ADD_KINDS_WGSL as __LP_KINDS, LP_GET_W_WGSL as __LP_GETW, LP_SET_W_WGSL as __LP_SETW, LP_CLEAR_WGSL as __LP_CLEAR, LP_END_WGSL as __LP_END, LP_MSRC_WGSL as __LP_MSRC, LP_SET_MSRC_WGSL as __LP_SETMSRC, LP_GET3_WGSL as __LP_GET3, LP_SET3_WGSL as __LP_SET3, LP_LOBES_WGSL as __LP_LOBES, LP_LIGHT_WGSL as __LP_LIGHT, LP_HITS_WGSL as __LP_HITS')
          + withRindrFeature(code),
        map: null,
      };
    },
  };
}

// Adaptive sampling (src/scripts/adaptive-sampling.js, notes/pathtracer.md "Adaptive sampling" – fails loudly if the
// library changed, check on every update):
// - megakernel: before a sample is stored its running moments are updated (after rindr-nan-guard: the guarded sample;
//   before rindr-light-passes: both kernel variants get it – off while passes render). Pixels declared done need no
//   patch: the adaptive pass sets their count to the maximum – the library skips them and counts them finished
//   (denoiser, complete) as its own
// - render task: after every full sample the adaptive pass (pathtracer.js _adaptiveCycle via adaptiveCycle()) – it
//   may declare the image finished (returns the maximum; rindr-progress reports the count after it)
const ADAPTIVE_MODULE = fileURLToPath(new URL('./src/scripts/adaptive-sampling.js', import.meta.url));
function adaptivePatch() {
  return {
    name: 'rindr-adaptive',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        if (code.split(from).length !== 2) this.error(`rindr-adaptive: "${from.trim()}" not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, () => to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        replaceOnce('textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ${ SAMPLE_DISPATCHED_FLAG }u | nextSampleCount ) );', `\${ __AD_MOMENTS }( indexUV.y * targetDimensions.x + indexUV.x, sampleCount, resultColor.rgb );
				textureStore( \${ params.sampleCountTarget }, indexUV, vec4( \${ SAMPLE_DISPATCHED_FLAG }u | nextSampleCount ) );`);
        return { code: `import { AD_MOMENTS_WGSL as __AD_MOMENTS } from ${JSON.stringify(ADAPTIVE_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/MegaKernelPathTracer.js')) {
        replaceOnce('let completedSamples = 0;', 'let completedSamples = 0;\n\t\tconst adaptiveTask = {};   // RINDR adaptive sampling: state of this render (a restart makes a new task)');
        replaceOnce('\t\t\tcompletedSamples ++;\n', `\t\t\tcompletedSamples ++;
			// RINDR adaptive sampling: may finish the image early (every pixel below the noise threshold)
			completedSamples = __adaptiveCycle( this, completedSamples, adaptiveTask );
`);
        return { code: `import { adaptiveCycle as __adaptiveCycle } from ${JSON.stringify(ADAPTIVE_MODULE)};\n` + code, map: null };
      }
      return null;
    },
  };
}

// three.js r187 (Renderer.compileAsync, precompile state): three issues with how RINDR calls it – a pass sets its render
// target, calls compileAsync and restores the target right away; several passes do so one after another.
//  1. compileAsync begins its first work item synchronously and stops in the middle of the node build (awaiting it)
//     with that item's state active; the next compileAsync of the caller overwrote it and set it to null – the first
//     one then failed ("Cannot destructure property 'useFrameBufferTarget' of 'this._precompilationState'").
//  2. Finishing a work item restored the render target and MRT of the time of the call, not what was active when it
//     began – later, in another task, it set the pass's target again that the caller had long restored.
//  3. Work items of two calls interleaved, each overwriting the one state.
// Patched: _beginPreCompile remembers what is active (target, MRT, an outer state), _finishPreCompile restores exactly
// that; work items start at the earliest in the next microtask (the caller has restored its target by then – objects
// and their state are still collected synchronously at the call) and calls work off their items one after another
// (pipelines still compile in parallel). Remove when three.js handles this itself.
function threeCompileStatePatch() {
  return {
    name: 'rindr-three-compile-state',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three/build/three.webgpu.js')) return null;
      const replaceOnce = (from, to) => {
        if (code.split(from).length !== 2) this.error(`rindr-three-compile-state: anchor not found exactly once in three.webgpu.js (three.js changed?): ${from.slice(0, 70)}`);
        code = code.replace(from, () => to);
      };
      // 1 + 2: begin remembers what is active, finish restores it (and an outer state begun before)
      replaceOnce('\t\tconst { useFrameBufferTarget, renderTarget, mrt, renderContext, item } = precompilationState;',
        '\t\tconst { useFrameBufferTarget, renderTarget, mrt, renderContext, item } = precompilationState;\n'
        + '\t\tprecompilationState.__rindrRestore = { target: this._renderTarget, face: this._activeCubeFace, mip: this._activeMipmapLevel, mrt: this._mrt, outer: this._precompilationState };');
      replaceOnce('const { useFrameBufferTarget, outputRenderTarget, activeCubeFace, activeMipmapLevel, outputMRT, previousRenderContext, item, materialSide } = this._precompilationState;',
        'const __rindrState = this._precompilationState;\n\t\tif ( __rindrState === null ) return;\n'
        + '\t\tconst { previousRenderContext, item, materialSide, __rindrRestore } = __rindrState;');
      replaceOnce('if ( useFrameBufferTarget === true ) this.setRenderTarget( outputRenderTarget, activeCubeFace, activeMipmapLevel );\n\t\tthis.setMRT( outputMRT );',
        'this.setRenderTarget( __rindrRestore.target, __rindrRestore.face, __rindrRestore.mip );\n\t\tthis.setMRT( __rindrRestore.mrt );');
      replaceOnce('\t\tthis._callDepth --;\n\n\t\tthis._precompilationState = null;',
        '\t\tthis._callDepth --;\n\n\t\tthis._precompilationState = __rindrRestore.outer;');
      // 1 + 3: work items never start synchronously, calls one after another
      replaceOnce('\t\tfor ( const item of compilationPromises ) {',
        '\t\tconst __rindrPrevious = this.__rindrCompileChain;\n\t\tlet __rindrDone;\n'
        + '\t\tconst __rindrChain = this.__rindrCompileChain = new Promise( resolve => { __rindrDone = resolve; } );\n'
        + '\t\tawait __rindrPrevious;\n'
        + '\t\ttry {\n\t\tfor ( const item of compilationPromises ) {');
      replaceOnce('\t\t\tif ( scheduler.needsYield() ) await scheduler.yield();\n\n\t\t}\n\n\t\tawait Promise.all( compilingPipelines );',
        '\t\t\tif ( scheduler.needsYield() ) await scheduler.yield();\n\n\t\t}\n'
        + '\t\t} finally {\n\t\t\t__rindrDone();\n\t\t\tif ( this.__rindrCompileChain === __rindrChain ) this.__rindrCompileChain = null;\n\t\t}\n\n'
        + '\t\tawait Promise.all( compilingPipelines );');
      return { code, map: null };
    },
  };
}

// three.js r187 (compute node disposed while compileComputeAsync builds it): compileComputeAsync registers the node's
// 'dispose' listener first and then builds the node asynchronously (yields between the build stages); the bindings and
// the pipeline come only after the build. A dispose in that window – the path tracer replaces its kernel's compute node
// on every rebuild (scene, materials, camera), also while that kernel is still compiling – ran
// Bindings.deleteForCompute, which builds a node without bindings synchronously just to find bindings to destroy:
// the whole megakernel again on the main thread, with the kernel's context as it is now (three-gpu-pathtracer mutates
// it before the rebuild – in setScene the new scene data still lack getCameraRay: "this.proxyNode.setup is not a
// function", thrown out of the library's setScene – the new scene stayed half set, RINDR's HQ waited for good).
// Afterwards the async build went on and created bindings and a pipeline for the dead node (never released).
// Patched: deleteForCompute only destroys bindings that were created; compileComputeAsync stops building a node disposed
// meanwhile (at the next yield between the build stages – its later stages would resolve the library's context proxies,
// shared objects that the newest setup points at, to the new scene's nodes: TSL warnings "Declaration name 'bvh_objects'
// … renamed") and creates no bindings or pipeline for it. Remove when three.js handles this itself
// (tools/upstream/findings.md).
function threeComputeDisposePatch() {
  return {
    name: 'rindr-three-compute-dispose',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three/build/three.webgpu.js')) return null;
      const replaceOnce = (from, to) => {
        if (code.split(from).length !== 2) this.error(`rindr-three-compute-dispose: anchor not found exactly once in three.webgpu.js (three.js changed?): ${from.slice(0, 70)}`);
        code = code.replace(from, () => to);
      };
      replaceOnce('\t\tconst bindings = computeNodeData.bindings || this.nodes.getForCompute( computeNode ).bindings;\n\n\t\tthis._destroyBindings( bindings );',
        '\t\t// RINDR (astro.config.mjs): no bindings yet (still building) – nothing to destroy, never build here\n'
        + '\t\tif ( computeNodeData.bindings !== undefined ) this._destroyBindings( computeNodeData.bindings );');
      replaceOnce('\t\t\tawait nodes.getForComputeAsync( computeNode, yieldCompile );\n',
        '\t\t\t// RINDR (astro.config.mjs): disposed during the build – no bindings, no pipeline for it\n'
        + '\t\t\tlet __rindrGone = false;\n'
        + '\t\t\tconst __rindrOnDispose = () => { __rindrGone = true; };\n'
        + '\t\t\tcomputeNode.addEventListener( \'dispose\', __rindrOnDispose );\n'
        + '\t\t\ttry {\n\t\t\t\tawait nodes.getForComputeAsync( computeNode, async () => {\n'
        + '\t\t\t\t\tawait yieldCompile();\n'
        + '\t\t\t\t\tif ( __rindrGone ) throw new Error( \'compute node disposed while building\' );\n'
        + '\t\t\t\t} );\n'
        + '\t\t\t} catch ( error ) {\n\t\t\t\tif ( ! __rindrGone ) throw error;\n'
        + '\t\t\t} finally {\n\t\t\t\tcomputeNode.removeEventListener( \'dispose\', __rindrOnDispose );\n\t\t\t}\n'
        + '\t\t\tif ( __rindrGone ) {\n\t\t\t\tonLoaded();\n\t\t\t\tcontinue;\n\t\t\t}\n');
      return { code, map: null };
    },
  };
}

// Invalid samples (megakernel – fails loudly if the library changed, check on every update): the library rarely produces
// inf/NaN (rough glass), such a sample would stay in the pixel's mean until the next
// restart. The sample is dropped instead – the pixel keeps its mean (first sample: black). Checked on the bits: a
// compiler may fold x != x away.
function nanGuardPatch() {
  return {
    name: 'rindr-nan-guard',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const from = /\n(\t+)let blendedColor = \$\{ weightedAlphaBlendFn \}\( prevColor, resultColor, /;
      if ((code.match(new RegExp(from.source, 'g')) || []).length !== 1) this.error('rindr-nan-guard: accumulation not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      code = code.replace(from, (m, tab) => `
${tab}// RINDR NaN guard (astro.config.mjs): drop a sample with inf/NaN – exponent bits all set
${tab}if ( any( ( bitcast<vec4u>( resultColor ) & vec4u( 0x7f800000u ) ) == vec4u( 0x7f800000u ) ) ) {

${tab}\tresultColor = select( prevColor, vec4f( 0, 0, 0, 1 ), f32( sampleCount ) == 0.0 );

${tab}}${m}`);
      return { code, map: null };
    },
  };
}

// Ray offset near the origin (fails loudly if the library changed, check on every update): the library's offsetRayOrigin
// (the method of "A Fast and Robust Method for Avoiding Self-Intersection") moves a ray start 256 float steps of each
// coordinate off the surface, and a fixed 1/65536 below |coordinate| 1/32 – constants for scenes in metres. RINDR works
// in mm: near a coordinate plane through the origin (the model's centre) the offset shrank to nanometres, while the hit
// point's error follows the triangle's corners – long triangles across that plane hit their own surface (dark line along
// x ≈ 0, notes/pathtracer.md "Ray offset"). Below 32 mm the offset stays at its value at 32 mm (2^-10 mm ≈ 1 µm,
// continuous at the boundary); above it, unchanged. Covers every user of the function (library kernels, light samples,
// RINDR's caustics, guides, glass shadow).
function rayOffsetPatch() {
  return {
    name: 'rindr-ray-offset',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/utils.wgsl.js')) return null;
      const from = /\n(\t+)let origin = 1\.0 \/ 32\.0;\n\t+let floatScale = 1\.0 \/ 65536\.0;/;
      if ((code.match(new RegExp(from.source, 'g')) || []).length !== 1) this.error('rindr-ray-offset: offsetRayOrigin constants not found exactly once in utils.wgsl.js (three-gpu-pathtracer changed?)');
      code = code.replace(from, (m, tab) => `
${tab}// RINDR (astro.config.mjs rindr-ray-offset): scene in mm – below 32 mm the offset of 32 mm (256 steps there = 2^-10)
${tab}let origin = 32.0;
${tab}let floatScale = 1.0 / 1024.0;`);
      return { code, map: null };
    },
  };
}

// Cloud volumes (src/scripts/clouds.js, cloud-pt.js – fails loudly if the library changed, check on every update):
// - megakernel: a hit on a volume box (cloud proxy and grid volume ptVolume 3, splat volume ptVolume 6) runs the shared
//   volume walk (volume-walk.patch.wgsl), right after the material is read; its light samples carry a //@glass-shadow
//   marker (rindr-glass-shadow runs after this plugin; its shadow test takes the volumes' transmittance – glass-shadow.js)
// - the meshes with a cloud material are hidden in the path tracer (RINDR's shading model, pt-shading.js) – the proxy
//   stands in for them
const CLOUD_PT_MODULE = fileURLToPath(new URL('./src/scripts/materials/cloud-pt.js', import.meta.url));
// one walk for all participating media – cloud volumes (ptVolume 3) and the splat volume (ptVolume 6,
// src/scripts/splat/splat-volume.js, splat-pt.js): src/scripts/volume-pt.js + volume-walk.patch.wgsl
const SPLAT_PT_MODULE = fileURLToPath(new URL('./src/scripts/splat/splat-pt.js', import.meta.url));
const VOLUME_PT_MODULE = fileURLToPath(new URL('./src/scripts/volume-pt.js', import.meta.url));
const VOLUME_WALK_PATCH = fileURLToPath(new URL('./src/scripts/volume-walk.patch.wgsl', import.meta.url));
// Traced Gaussian splats (src/scripts/splat/gaussian-pt.js – notes/splats.md "Gaussian Ray Tracing"; kernel feature
// 'gaussians', fails loudly if the library changed – check on every update):
// - after each ray test: the Gaussians on the stretch up to the hit (or into the distance), front to back – baked colours
//   light the path (emission), the throughput keeps what passes; scans (primary off) not for camera rays
// - the splats' box (ptVolume 6) is invisible to every ray test while they are traced (RINDR's shading model: its
//   getHitOpacity is 0 – pt-shading.js), so camera, path and shadow rays pass it without a hit
// - shadow rays: their transmittance (rindr-glass-shadow appends it)
// (three-gpu-pathtracer 0.0.29+: the light sample of a relit Gaussian is the library's sampleLight – light, environment
// or glowing triangles, selection pdf included – and its weight getDirectLight; a light passed before the scatter is
// gathered like the library's segment light hits)
const GAUSSIAN_PT_MODULE = fileURLToPath(new URL('./src/scripts/splat/gaussian-pt.js', import.meta.url));
function gaussianPatch() {
  return {
    name: 'rindr-gaussians',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-gaussians: ${from} not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      replaceOnce(/\n(\t+)let surfaceDist = select\( \$\{ LIGHT_FAR_DISTANCE \}, hitResult\.dist, didHitSurface \);\n/, (m, tab) => m + gate('gaussians', `
${tab}// RINDR traced Gaussian splats (gaussian-pt.js): the ones on this stretch
${tab}if ( \${ __GX.on } > 0.5 && ( bounce > 0u || \${ __GX.primary } > 0.5 ) ) {

${tab}\tif ( \${ __GX.mode } == 0u && bounce > 0u ) {

${tab}\t\t// baked, after a bounce: the Gaussian that catches the ray lights the path, which ends there (expected value =
${tab}\t\t// the blending, one traversal instead of every Gaussian on the way – like the grid's collision)
${tab}\t\tlet gxC = \${ __GX.march }( traceOrigin, ray.direction, surfaceDist, 2u, 1.0, u32( \${ rand1 }( 215u ) * 4294967040.0 ) );
${tab}\t\tif ( gxC.x >= 0.0 ) {

${tab}\t\t\tlightHitColor += \${ getLightHitsFn }( ray.origin, ray.direction, rayStart, rayStart + gxC.x, throughputColor, scatterPdf, misEnabled != 0u && ! mediumScattered, bounce ).rgb;
${tab}\t\t\tlet gxCaught = \${ __GX.light }( gxC.y, ray.direction );
${tab}\t\t\tresultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * gxCaught, bounce ), 0.0 );
${tab}\t\t\tbreak;

${tab}\t\t}

${tab}\t} else if ( \${ __GX.mode } == 0u ) {

${tab}\t\t// baked, camera ray: their light front to back (no noise), the throughput keeps what passes
${tab}\t\tlet gxSeg = \${ __GX.march }( traceOrigin, ray.direction, surfaceDist, 0u, 1.0, u32( \${ rand1 }( 216u ) * 4294967040.0 ) );
${tab}\t\tif ( gxSeg.a < 1.0 ) {

${tab}\t\t\tresultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * gxSeg.rgb, bounce ), 0.0 );
${tab}\t\t\tthroughputColor *= gxSeg.a;

${tab}\t\t}

${tab}\t} else {

${tab}\t\t// relit: scattered at the Gaussian that catches the ray (probability = its response) – surface: diffuse + GGX
${tab}\t\t// around its shortest axis (gaussian-pt.js, like the raster), volume: in every direction; a light sample like the
${tab}\t\t// library's at a surface
${tab}\t\tlet gxE = \${ __GX.march }( traceOrigin, ray.direction, surfaceDist, 2u, 1.0, u32( \${ rand1 }( 211u ) * 4294967040.0 ) );
${tab}\t\tif ( gxE.x >= 0.0 ) {

${tab}\t\t\t// the lights passed on the way to the scatter (the library gathers them per segment, after this)
${tab}\t\t\tlightHitColor += \${ getLightHitsFn }( ray.origin, ray.direction, rayStart, rayStart + gxE.x, throughputColor, scatterPdf, misEnabled != 0u && bounce > 0u && ! mediumScattered, bounce ).rgb;
${tab}\t\t\tlet gxPos = traceOrigin + ray.direction * gxE.x;
${tab}\t\t\tlet gxSurface = \${ __GX.mode } == 1u;
${tab}\t\t\tlet gxN = \${ __GX.normal }( gxE.y, ray.direction );
${tab}\t\t\tresultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * \${ __GX.glow }, bounce ), 0.0 );
${tab}\t\t\tlet gxAlbedo = min( \${ __GX.albedo }( gxE.y, ray.direction ), vec3f( 0.98 ) );
${tab}\t\t\tlet gxWo = - ray.direction;
${tab}\t\t\tif ( ! gxSurface ) {

${tab}\t\t\t\tthroughputColor *= gxAlbedo;   // surface: the albedo is in its BSDF

${tab}\t\t\t}
${tab}\t\t\tisFullyTransmissive = false;
${tab}\t\t\tgsRough = true;
${tab}\t\t\tgsCaustic = false;
${tab}\t\t\tif ( misEnabled != 0u ) {

${tab}\t\t\t\t// one light, the environment or the glowing triangles by their estimated contribution (pdf × selection)
${tab}\t\t\t\tlet gxLight = \${ sampleLightFn }( gxPos, \${ rand4 }( 212u ) );
${tab}\t\t\t\t// f · cos and the sampling pdf: isotropic phase (volume) or the surface BSDF
${tab}\t\t\t\tvar gxF = vec3f( 0.0795774715 );
${tab}\t\t\t\tvar gxPhase = 0.0795774715;
${tab}\t\t\t\tif ( gxSurface ) {

${tab}\t\t\t\t\tlet gxEv = \${ __GX.surfaceEval }( gxN, gxWo, gxLight.direction, gxAlbedo );
${tab}\t\t\t\t\tgxF = gxEv.rgb;
${tab}\t\t\t\t\tgxPhase = gxEv.a;

${tab}\t\t\t\t}
${tab}\t\t\t\tif ( gxLight.pdf > 0.0 && gxPhase > 0.0 ) {

${tab}\t\t\t\t\tlet gxShadowMax = gxLight.dist;
${tab}\t\t\t\t\t//@glass-shadow gxPos | gxLight.direction | gxShadowMax | gxLight.direction | false
${tab}\t\t\t\t\tif ( any( gsShadow > vec3f( 0.0 ) ) ) {

${tab}\t\t\t\t\t\t// through glass the full weight (skipped occlusion 1: its bsdf-sampled counterpart is a caustic path)
${tab}\t\t\t\t\t\tlet gxDirect = \${ getDirectLightFn }( gxLight.pdf, gxLight.emission, gxLight.lightType, gxF, gxPhase, gsShadow, select( 0.0, 1.0, gsGlass ), throughputColor, bounce + 1u, maxBounces + glassBounce );
${tab}\t\t\t\t\t\tresultColor += vec4f( gxDirect, 0.0 );

${tab}\t\t\t\t\t}

${tab}\t\t\t\t}

${tab}\t\t\t}
${tab}\t\t\tlet gxU = \${ rand4 }( 213u ).xyz;
${tab}\t\t\tvar gxDir = \${ __GX.sphere }( gxU.xy );
${tab}\t\t\tvar gxPdf = 0.0795774715;
${tab}\t\t\tif ( gxSurface ) {

${tab}\t\t\t\tgxDir = \${ __GX.surfaceSample }( gxN, gxWo, gxAlbedo, gxU );
${tab}\t\t\t\tlet gxEv = \${ __GX.surfaceEval }( gxN, gxWo, gxDir, gxAlbedo );
${tab}\t\t\t\tif ( gxEv.a <= 0.0 ) {

${tab}\t\t\t\t\tbreak;   // below the surface (GGX reflection at a grazing angle)

${tab}\t\t\t\t}
${tab}\t\t\t\tgxPdf = gxEv.a;
${tab}\t\t\t\tthroughputColor *= gxEv.rgb / gxPdf;

${tab}\t\t\t}
${tab}\t\t\tscatterPdf = gxPdf;
${tab}\t\t\tminPdf = min( minPdf, gxPdf );
${tab}\t\t\tmediumScattered = false;
${tab}\t\t\t// russian roulette from the 3rd bounce (the albedo only ever lowers the throughput; the library's own one
${tab}\t\t\t// comes after a surface, which this event skips)
${tab}\t\t\tif ( bounce >= 2u ) {

${tab}\t\t\t\tlet gxKeep = clamp( max( max( throughputColor.r, throughputColor.g ), throughputColor.b ), 0.05, 0.98 );
${tab}\t\t\t\tif ( \${ rand1 }( 217u ) > gxKeep ) {

${tab}\t\t\t\t\tbreak;

${tab}\t\t\t\t}
${tab}\t\t\t\tthroughputColor /= gxKeep;

${tab}\t\t\t}
${tab}\t\t\tray.origin = gxPos;
${tab}\t\t\ttraceOrigin = ray.origin;
${tab}\t\t\trayStart = 0.0;
${tab}\t\t\tray.direction = gxDir;
${tab}\t\t\tmaxDist = 0.0;
${tab}\t\t\t\${ rngNextBounce }();
${tab}\t\t\tcontinue;

${tab}\t\t}

${tab}\t}

${tab}}
`));
      // the camera ray missing everything: the library assigns the background – after Gaussians on the way their light
      // stays and the background shows through what they let pass (alpha: their opacity over the background's)
      replaceOnce(/\n(\t+)resultColor = vec4f\( background, bg\.a \);\n/, (m, tab) => `\n${tab}` + gate('gaussians', `
${tab}if ( any( throughputColor < vec3f( 1.0 ) ) || any( resultColor.rgb > vec3f( 0.0 ) ) ) {

${tab}\tlet gxBg = background * throughputColor;
${tab}\tresultColor = vec4f( resultColor.rgb + gxBg, 1.0 - ( throughputColor.r + throughputColor.g + throughputColor.b ) / 3.0 * ( 1.0 - bg.a ) );

${tab}} else {

${tab}\tresultColor = vec4f( background, bg.a );

${tab}}
`, `resultColor = vec4f( background, bg.a );`) + '\n');
      return { code: withRindrFeature(`import { GAUSS_PT as __GX } from ${JSON.stringify(GAUSSIAN_PT_MODULE)};\n` + code), map: null };
    },
  };
}

function cloudPatch() {
  return {
    name: 'rindr-cloud',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const anchor = /\n\t+let materialInfo = \$\{ materialsStorage \}\[ objectInfo\.materialIndex \];\n/;
      if ((code.match(new RegExp(anchor.source, 'g')) || []).length !== 1) this.error('rindr-cloud: materialInfo not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      code = code.replace(anchor, m => m + gate('volume', readFileSync(VOLUME_WALK_PATCH, 'utf8').replace(/^(\/\/[^\n]*\n)+/, '')));
      return { code: withRindrFeature(`import { CLOUD_PT as __CLOUD } from ${JSON.stringify(CLOUD_PT_MODULE)};\nimport { SPLAT_PT as __SPLAT } from ${JSON.stringify(SPLAT_PT_MODULE)};\nimport { VOLUME_PT as __VOL } from ${JSON.stringify(VOLUME_PT_MODULE)};\n` + code), map: null };
    },
  };
}

// Wool fibres (src/scripts/materials/wool.js, wool-pt.js – fails loudly if the library changed, check on every update):
// - PathtracerBVHComputeData (the path tracer's ray tests): a triangle of a wool mesh (ptVolume 4) also tests its shells
//   and keeps fibre hits only (wool-hit.patch.wgsl) – in the first-hit test (camera, bounces, the glass-shadow walk, the
//   volume walk) and in the library's shadow test (a fibre stops the light like an opaque face); the fibre length in
//   local units is set when the ray enters the object (from its material: fogVolume 4, iridescenceThicknessMinimum).
//   Kernel feature 'wool' (rindrFeature – the library rebuilds its kernels when the set changes, the ray test with them)
// - the BVH bounds of wool geometries hold the fibres: RINDR's shading model wraps PathtracerBVHComputeData.getBVH
//   (pt-shading.js, wool-bounds.js – no source patch)
// - megakernel: a fibre hit is shaded at the fibre (position, facing normal) – its colour factor (darker towards the
//   roots, tinted per fibre) goes to RINDR's surface record (rindrWoolSetTint → pt-shading.js: colour, sheen)
const WOOL_PT_MODULE = fileURLToPath(new URL('./src/scripts/materials/wool-pt.js', import.meta.url));
const WOOL_HIT_PATCH = fileURLToPath(new URL('./src/scripts/materials/wool-hit.patch.wgsl', import.meta.url));
const WOOL_SHADE = `
						// RINDR wool (wool.js, wool-pt.js): a fibre hit lies above the base triangle – shaded there; the surface
						// below (seen between the fibres and where shells part at hard edges) in the colour of the roots
						if ( materialInfo.fogVolume == 4 ) {

							let wlHit = traceOrigin + ray.direction * hit.dist;
							let wlShade = \${ __WOOL.shade }( wlHit, vertexData.position, objectInfo.inverseMatrixWorld, ray.direction, max( materialInfo.iridescenceThicknessMinimum, 1e-9 ) );
							if ( wlShade.x > 0.0 ) {

								vertexData.position = wlHit;
								vertexData.normal = vec4f( hit.normal, 0.0 );

							}
							\${ __WOOL.setTint }( wlShade.y );

						}
`;
// the fibre test (wool-hit.patch.wgsl) in a ray test: the first hit keeps the nearest fibre; a shadow ray stops at the
// first fibre (objects hidden from shadow rays pass)
function woolHit(shadow) {
  let code = readFileSync(WOOL_HIT_PATCH, 'utf8').replace(/^(\/\/[^\n]*\n)+/, '');
  if (!shadow) return code;
  const flag = /\n\t+didHit = true;\n/;
  if (!flag.test(code)) throw new Error('rindr-wool: "didHit = true;" not found in wool-hit.patch.wgsl');
  code = code.replace(flag, '\n')
    .replace('if ( ${ woolLength } > 0.0 ) {', 'if ( ${ woolLength } > 0.0 && ${ storage.objects }[ ${ currentObjectIndex } ].visibleToShadowRays != 0u ) {');
  return code + `
						if ( result.didHit ) {

							return \${ STOP_TRAVERSAL }u;

						}
`;
}
// replace in the text of one WGSL function of a module (from "fn <name>(" to the next "fn ")
function inWgslFn(code, name, from, to, error) {
  const start = code.indexOf(`fn ${name}(`);
  if (start < 0) error(`fn ${name} not found`);
  const next = code.indexOf('\n\t\t\t\tfn ', start + 1);
  const end = next < 0 ? code.length : next;
  const body = code.slice(start, end);
  const n = typeof from === 'string' ? body.split(from).length - 1 : (body.match(new RegExp(from.source, 'g')) || []).length;
  if (n !== 1) error(`${from} not found exactly once in fn ${name}`);
  return code.slice(0, start) + body.replace(from, to) + code.slice(end);
}
function woolPatch() {
  return {
    name: 'rindr-wool',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const error = m => this.error(`rindr-wool: ${m} in ${name} (three-gpu-pathtracer changed?)`);
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) error(`${from} not found exactly once`);
        code = code.replace(from, to);
      };
      const head = `import { WOOL_PT as __WOOL } from ${JSON.stringify(WOOL_PT_MODULE)};\n`;
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        // the fibre length of the object the ray is in (local units, 0: no wool) – from its material
        replaceOnce("const scratchRayScalar = float( 1.0 ).toVar( 'bvh_rayScalar' );", m => `${m}
		const woolLength = float( 0.0 ).toVar( 'bvh_woolLength' );
		const __woolMaterials = __contextProxy( 'shadingModel.storage.materials' );`);
        replaceOnce(/\n(\t+)\$\{ currentObjectIndex \} = objectIndex;\n/, (m, tab) => m + gate('wool', `
${tab}let woolMaterial = \${ storage.objects }[ objectIndex ].materialIndex;
${tab}\${ woolLength } = select( 0.0, \${ __woolMaterials }[ woolMaterial ].iridescenceThicknessMinimum / \${ scratchRayScalar }, \${ __woolMaterials }[ woolMaterial ].fogVolume == 4 );
`));
        const triangle = /\n(\t+)var triResult = \$\{ intersectRayTriangle \}\( ray, a, b, c, 0\.0 \);/;
        code = inWgslFn(code, 'intersectRange', triangle, m => '\n' + gate('wool', woolHit(false)) + m, error);
        code = inWgslFn(code, 'intersectShadowRange', triangle, m => '\n' + gate('wool', woolHit(true)) + m, error);
        return { code: withRindrFeature(head + `import { contextProxy as __contextProxy } from 'three-mesh-bvh/webgpu';\n` + code), map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        replaceOnce(/\n\t+vertexData\.position = \( objectInfo\.matrixWorld \* vec4f\( vertexData\.position, 1\.0 \) \)\.xyz;\n/, m => m + gate('wool', WOOL_SHADE));
        return { code: withRindrFeature(head + code), map: null };
      }
      return null;
    },
  };
}

// Soap film (src/scripts/materials/soap.js, soap-pt.js – fails loudly if the library changed, check on every update):
// the film thickness from the noise is RINDR's shading model's (pt-shading.js wraps getSurfaceRecord – no source patch);
// the interference is the library's own thin film on a matched-IOR (ior 1) transmissive surface. Here only: passing a
// film does not count as a bounce (two per bubble – bubbles behind bubbles), a budget of its own next to the glass
// bounces (rindr-glass-bounces runs before: its counter is in every bounce limit – loop, path end, light sample MIS –
// and the film counter joins it there)
const SOAP_PT_MODULE = fileURLToPath(new URL('./src/scripts/materials/soap-pt.js', import.meta.url));
function soapPatch() {
  return {
    name: 'rindr-soap',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const decl = /\n(\t+)var glassBounce = 0u;/;
      const next = /\n(\t+)if \( \( scatterRec\.isTransmissive \|\| /;
      for (const re of [decl, next]) if ((code.match(new RegExp(re.source, 'g')) || []).length !== 1) this.error(`rindr-soap: ${re} not found exactly once in PathTracerMegaKernel.js (rindr-glass-bounces / three-gpu-pathtracer changed?)`);
      const limit = 'maxBounces + glassBounce';
      if (code.split(limit).length - 1 < 3) this.error(`rindr-soap: "${limit}" not found in the loop, the path end and the light sample of PathTracerMegaKernel.js (rindr-glass-bounces changed?)`);
      code = code.replace(decl, (m, tab) => `${m}\n${tab}var filmBounce = 0u;`);
      code = code.split(limit).join(`${limit} + filmBounce`);
      // a refraction through a soap film within its budget: the film counter, not the glass one
      code = code.replace(next, (m, tab) => `\n${tab}` + gate('soap', `if ( scatterRec.isTransmissive && materialInfo.fogVolume == 5 && filmBounce < \${ __SOAP.filmBounces } ) {\n\n${tab}\tfilmBounce ++;\n\n${tab}} else `) + m.slice(1 + tab.length));
      return { code: withRindrFeature(`import { SOAP_PT as __SOAP } from ${JSON.stringify(SOAP_PT_MODULE)};\n` + code), map: null };
    },
  };
}

// Rounded edges (src/scripts/materials/edges.js – fails loudly if the library changed, check on every update): a hit on a
// material with an edge radius (stand-in anisotropyRotation, anisotropy 0 – the library's anisotropy is zero then)
// bends the object-space normal with the same function as the raster (EDGE_WGSL), before it goes to world space. The
// geometry's block of edge data: the object record's spare word _alignment0 (pt-shading.js writes it); the vertex: the
// hit's index – three-mesh-bvh 0.10 counts it within the geometry's block.
const EDGES_MODULE = fileURLToPath(new URL('./src/scripts/materials/edges.js', import.meta.url));
const EDGE_NORMAL = `
						// RINDR rounded edges (edges.js): the normal near sharp edges like a fillet, object space – on the
						// camera ray and the first bounce (reflections of the edges); deeper bounces barely show it
						if ( materialInfo.anisotropyRotation != 0.0 && materialInfo.anisotropy == 0.0 && bounce < \${ __EDGE_BOUNCES } ) {

							let edScale = ( length( objectInfo.matrixWorld[ 0 ].xyz ) + length( objectInfo.matrixWorld[ 1 ].xyz ) + length( objectInfo.matrixWorld[ 2 ].xyz ) ) / 3.0;
							vertexData.normal = vec4f( \${ __EDGES }( vertexData.position.xyz, vertexData.normal.xyz, hit.indices.x, objectInfo._alignment0, materialInfo.anisotropyRotation / max( edScale, 1e-30 ), materialInfo.edgeStrength ), 0.0 );

						}
`;
function edgesPatch() {
  return {
    name: 'rindr-edges',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const anchor = /\n\t+var vertexData = \$\{ sampleTrianglePointFn \}\( hit\.barycoord, hit\.indices, objectInfo\.attributesOffset \);\n/;
      if ((code.match(new RegExp(anchor.source, 'g')) || []).length !== 1) this.error('rindr-edges: vertexData not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      code = code.replace(anchor, m => m + gate('edges', EDGE_NORMAL));
      return { code: withRindrFeature(`import { EDGE_WGSL as __EDGES, EDGE_BOUNCES as __EDGE_BOUNCES } from ${JSON.stringify(EDGES_MODULE)};\n` + code), map: null };
    },
  };
}

// Hair and fur (src/scripts/curves/ – fails loudly if the library changed, check on every update): a mesh of curve
// pieces (curve-mesh.js, userData.ptCurves) carries the object flag in the record's spare word 38 (_alignment1 –
// written by RINDR's shading model, pt-shading.js); its triangles (a, b, a) are straight pieces of hair – the ray tests
// (first hit and the library's shadow test) hit a cylinder from a to b with the radius in uv.x (mean of both ends,
// curve-pt.js curveRadiusFn), its normal from the axis; the piece a ray leaves and its neighbours on the same hair pass
// (curve-pt.js – RINDR's surface record notes the piece at every hit), other fibres are hit, from inside too. The
// megakernel puts the hit on the cylinder (the triangle gives the axis point); the hair model's frame, its parameters and
// its BSDF are RINDR's shading model's (surface record wrapper, bsdfSample / bsdfEvalPdf wrapped – pt-shading.js; here
// only the surface record's two fields). The BVH boxes are grown by the radius (pt-shading.js getBVH → growCurveBounds).
// Kernel feature 'curves' (kernel-features.js).
const CURVE_HIT = `
						// RINDR hair (curves/): a piece of hair – cylinder from a to b, radius uv.x; the piece the ray leaves and
						// its neighbours on the same hair are passed (curve-pt.js), every other fibre is hit, from inside too
						if ( \${ curveObject } != 0u ) {

							let i0 = indices.x;
							let i1 = indices.y;
							let cvSkip = \${ __curveSkip };
							if ( cvSkip.x == \${ currentObjectIndex } + 1u && ( i0 == cvSkip.y || i0 == cvSkip.z || i1 == cvSkip.y || i1 == cvSkip.z ) ) {

								continue;

							}
							let cvR = \${ __curveRadius }( i0, i1, attributesOffset );
							let cvAxis = b - a;
							let cvLen = length( cvAxis );
							if ( cvLen > 0.0 && cvR > 0.0 ) {

								let cvD = cvAxis / cvLen;
								let cvW = ray.origin - a;
								let cvDd = dot( ray.direction, cvD );
								let cvWd = dot( cvW, cvD );
								let cvDp = ray.direction - cvD * cvDd;
								let cvWp = cvW - cvD * cvWd;
								let cvA = dot( cvDp, cvDp );
								let cvB = dot( cvWp, cvDp );
								let cvC = dot( cvWp, cvWp ) - cvR * cvR;
								let cvDisc = cvB * cvB - cvA * cvC;
								let cvInside = cvC < 0.0;
								var cvT = - 1.0;
								var cvN = vec3f( 0.0 );
								if ( cvA > 1e-8 && cvDisc >= 0.0 ) {

									// from outside the near wall, from inside the far one; the normal across the fibre, from outside
									// always towards the ray (rays almost along the fibre made it point away – black dots)
									cvT = ( - cvB + select( - 1.0, 1.0, cvInside ) * sqrt( cvDisc ) ) / cvA;
									let cvS = cvWd + cvT * cvDd;
									cvT = select( - 1.0, cvT, cvS >= 0.0 && cvS <= cvLen );
									cvN = cvWp + cvDp * cvT;
									let cvFacing = - normalize( cvDp );
									cvN = select( cvFacing, normalize( cvN ), dot( cvN, cvN ) > cvR * cvR * 1e-4 && ( cvInside || dot( cvN, ray.direction ) < 0.0 ) );

								} else if ( cvA <= 1e-8 && ! cvInside ) {

									// along the fibre (a hair pointing at the camera): its end disc
									let cvEnd = select( cvLen, 0.0, cvDd > 0.0 );
									let cvTe = ( cvEnd - cvWd ) / cvDd;
									let cvPe = cvWp + cvDp * cvTe;
									if ( abs( cvDd ) > 1e-6 && dot( cvPe, cvPe ) <= cvR * cvR ) {

										cvT = cvTe;
										cvN = cvD * select( 1.0, - 1.0, cvDd > 0.0 );

									}

								}
								let cvDist = cvT * \${ scratchRayScalar };
								if ( cvT > 0.0 && ( ray.maxDist <= 0.0 || cvDist < ray.maxDist ) && ( ! result.didHit || cvDist < result.dist ) ) {

									let cvU = clamp( ( cvWd + cvT * cvDd ) / cvLen, 0.0, 1.0 );
									result.didHit = true;
									result.dist = cvDist;
									result.normal = cvN;
									result.side = select( 1.0, - 1.0, cvInside );
									result.barycoord = vec3f( 1.0 - cvU, cvU, 0.0 );
									result.indices = vec4u( indices, ti );
									didHit = true;

								}

							}
							continue;

						}
`;
// the fibre test in a ray test: the first hit keeps the nearest piece; a shadow ray stops at the first one (objects
// hidden from shadow rays pass)
function curveHit(shadow) {
  if (!shadow) return CURVE_HIT;
  const hit = /\n(\t+)if \( cvT > 0\.0 && \( ray\.maxDist <= 0\.0 \|\| cvDist < ray\.maxDist \) && \( ! result\.didHit \|\| cvDist < result\.dist \) \) \{\n[\s\S]*?\n\1\}\n/;
  if (!hit.test(CURVE_HIT)) throw new Error('rindr-curves: the hit block not found in CURVE_HIT');
  return CURVE_HIT.replace(hit, (m, tab) => `
${tab}if ( cvT > 0.0 && ( ray.maxDist <= 0.0 || cvDist < ray.maxDist ) && \${ storage.objects }[ \${ currentObjectIndex } ].visibleToShadowRays != 0u ) {

${tab}	result.didHit = true;
${tab}	return \${ STOP_TRAVERSAL }u;

${tab}}
`);
}
const CURVE_SHADE = `
						// RINDR hair (curves/): the hit lies on the cylinder around the axis point the triangle gives
						if ( objectInfo._alignment1 != 0u ) {

							vertexData.position = traceOrigin + ray.direction * hit.dist;
							vertexData.normal = vec4f( hit.normal, 0.0 );

						}
`;
const CURVE_PT_MODULE = fileURLToPath(new URL('./src/scripts/curves/curve-pt.js', import.meta.url));
function curvesPatch() {
  return {
    name: 'rindr-curves',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const error = m => this.error(`rindr-curves: ${m} in ${name} (three-gpu-pathtracer changed?)`);
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) error(`${from} not found exactly once`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        // whether the object the ray is in is hair (record word 38), the radius of a piece from the packed vertices
        replaceOnce("const scratchRayScalar = float( 1.0 ).toVar( 'bvh_rayScalar' );", m => `${m}
		const curveObject = uint( 0 ).toVar( 'bvh_curveObject' );
		const __curveRadius = __curveRadiusFn( this );`);
        replaceOnce(/\n(\t+)\$\{ currentObjectIndex \} = objectIndex;\n/, (m, tab) => m + gate('curves', `
${tab}\${ curveObject } = \${ storage.objects }[ objectIndex ]._alignment1;
`));
        // (the wool patch put its fibre test right before these lines)
        const triangle = /\n(\t+)var triResult = \$\{ intersectRayTriangle \}\( ray, a, b, c, 0\.0 \);/;
        code = inWgslFn(code, 'intersectRange', triangle, m => '\n' + gate('curves', curveHit(false)) + m, error);
        code = inWgslFn(code, 'intersectShadowRange', triangle, m => '\n' + gate('curves', curveHit(true)) + m, error);
        return { code: withRindrFeature(`import { CURVE_SKIP as __curveSkip, curveRadiusFn as __curveRadiusFn } from ${JSON.stringify(CURVE_PT_MODULE)};\n` + code), map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js')) {
        replaceOnce(/\n(\t)specularIntensity: 'f32',\n\}, 'SurfaceRecord' \);/, (m, tab) => m.replace("}, 'SurfaceRecord' );", `${tab}// rindr-curves: hair model (on, h, β_m, β_n) and (absorption, η) – pt-shading.js\n${tab}rindrHair: 'vec4f',\n${tab}rindrHairSigma: 'vec4f',\n}, 'SurfaceRecord' );`));
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        replaceOnce(/\n\t+vertexData\.position = \( objectInfo\.matrixWorld \* vec4f\( vertexData\.position, 1\.0 \) \)\.xyz;\n/, m => m + gate('curves', CURVE_SHADE));
        return { code: withRindrFeature(code), map: null };
      }
      return null;
    },
  };
}

// Cross-origin isolation: required for SharedArrayBuffer so three-mesh-bvh can build the BVH
// in parallel on several workers (= CPU cores). In production public/.htaccess sets the
// same headers.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

// App version ("About"): major.minor from package.json (raised by hand), patch = number of git commits – counts up
// with every commit, the same commit always gives the same version, nothing is written back. "-dev": built with
// uncommitted changes. Without git (source archive): package.json as it is. CI needs the full history
// (fetch-depth: 0 in .github/workflows/static.yml – a shallow clone counts 1).
function appVersion() {
  const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  const git = args => execSync(`git ${args}`, { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  try {
    const commits = git('rev-list --count HEAD');
    const dirty = git('status --porcelain') !== '';
    return `${version.split('.').slice(0, 2).join('.')}.${commits}${dirty ? '-dev' : ''}`;
  } catch {
    return version;
  }
}

// Texture filtering by ray cones (src/scripts/texture-lod.js – details there; the atlas with mip tiles, its sampleTexel
// and the cone per path are RINDR's shading model's – pt-texture-lod.js, pt-shading.js, no source patch): the material's
// reads give the uv scale of their map's transform (½ log2 |det|, as uvScaleLod) as the library's `lod` argument (unused
// upstream, always 0) – the
// reads of the surface record (getSurfaceRecordFunc: the maps, the bump gradient); the opacity, transmission and
// emission reads of the ray tests stay at 0 (they run without a footprint, full resolution). Fails loudly if the library
// changed – check on every update.
function textureLodPatch() {
  return {
    name: 'rindr-texture-lod',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js')) return null;
      const start = code.indexOf('export const getSurfaceRecordFunc');
      const end = code.indexOf('\n`;', start);
      if (start < 0 || end < 0) this.error('rindr-texture-lod: getSurfaceRecordFunc not found in material.wgsl.js (three-gpu-pathtracer changed?)');
      let body = code.slice(start, end), n = 0;
      const lod = key => `0.5 * log2( max( abs( determinant( mat2x2f( material.${key}Transform[ 0 ].xy, material.${key}Transform[ 1 ].xy ) ) ), 1e-20 ) )`;
      // the maps: let uvPrime = material.<map>Transform * … ; sampleTexel( uvPrime.xy,material.<map>, 0 )
      body = body.replace(/(\$\{ sampleTexel \}\( uvPrime\.xy, ?material\.(\w+), )0 \)/g, (m, head, key) => { n++; return `${head}${lod(key)} )`; });
      // the bump map's gradient (central differences around uv)
      body = body.replace(/(\$\{ sampleTexel \}\( uv [+-] d[xy], material\.bumpMap, )0 \)/g, (m, head) => { n++; return `${head}${lod('bumpMap')} )`; });
      const left = body.match(/sampleTexel \}\([^;]*?, 0(\.0)? \)/g) || [];
      if (n < 21 || left.length) this.error(`rindr-texture-lod: ${n} texture reads given their uv scale, ${left.length} left without (${left.join(' | ')}) in getSurfaceRecordFunc of material.wgsl.js (three-gpu-pathtracer changed?)`);
      return { code: code.slice(0, start) + body + code.slice(end), map: null };
    },
  };
}

// .env is not loaded into process.env for the config itself (prefix '' = all keys, read here only)
const fileEnv = loadEnv(process.env.NODE_ENV === 'production' ? 'production' : 'development', process.cwd(), '');

// Megakernel progress (three-gpu-pathtracer 0.0.29+ counts it only in a local variable of its render task): the
// samples every pixel has completed and the share of the current sample's tiles – RINDR reads both (_completedSamples,
// _tileProgress: first sample in one go, regions, injected pictures, motion samples). A reset drops the render task
// (the library's count starts over with the next one): both go back to 0 there – otherwise they kept the previous
// render's count until the next update, and loops that check them before updating (renderRegion, injectImage) saw a
// finished picture at once: every bucket after the first came back empty (black distributed image). Fails loudly if the
// library changed – check on every update.
function progressPatch() {
  return {
    name: 'rindr-progress',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/MegaKernelPathTracer.js')) return null;
      const once = (from, to) => {
        if (code.split(from).length !== 2) this.error(`rindr-progress: "${from}" not found exactly once in MegaKernelPathTracer.js (three-gpu-pathtracer changed?)`);
        code = code.replace(from, () => to);
      };
      once('let completedSamples = 0;', 'let completedSamples = 0;\n\t\tthis._completedSamples = 0;\n\t\tthis._tileProgress = 0;');
      once('updateDispatches ++;', 'updateDispatches ++;\n\t\t\t\t\tthis._tileProgress = ( x * tiles.y + y + 1 ) / tileCount;');
      once('completedSamples ++;', 'completedSamples ++;\n\t\t\tthis._completedSamples = completedSamples;\n\t\t\tthis._tileProgress = 0;');
      // (the backend's reset nulls the task – rebuild() calls it too; MegaKernelPathTracer has no reset of its own yet).
      // Only once a task has run: before, the fields stay absent – pathtracer.js reads that as "no task yet" and leaves
      // the first update to the library (_renderFirstSample: an update of ours before the library's first renderSample
      // made the task while it still counted its kernels as compiling – compileKernels skips with a task, it stayed in
      // the compiling stage and never rendered or denoised again)
      if (/\n\treset\(\) \{/.test(code)) this.error('rindr-progress: MegaKernelPathTracer.js has its own reset() now (three-gpu-pathtracer changed?)');
      once('\n\trebuild() {\n', '\n\treset() {\n\n\t\tsuper.reset();\n\t\tif ( \'_completedSamples\' in this ) {\n\n\t\t\tthis._completedSamples = 0;\n\t\t\tthis._tileProgress = 0;\n\n\t\t}\n\n\t}\n\n\trebuild() {\n');
      return { code, map: null };
    },
  };
}

// the path tracer's patches in their order (later ones build on earlier ones). Dropped with three-gpu-pathtracer 0.0.30
// because the library does it now (notes/pathtracer.md "The library and RINDR's changes"): the camera ray from far
// away, the atlas capacity, the emitters' next event estimation (its light tree of emissive triangles), the scattering
// media (its random walk), the perf patch (env table on the GPU, frame budget only with its adaptiveFrameBudget; its
// timing and size sync are switched off from pathtracer.js – canMeasureFrameTime, synchronizeRenderSize).
const PT_PATCHES = [
  ['progress', progressPatch], ['shadowCatcher', shadowCatcherPatch], ['bucket', bucketPatch], ['marble', marblePatch],
  ['openPbr', openPbrPatch], ['fresnelNormal', fresnelNormalPatch], ['opaqueLights', opaqueLightsPatch], ['glassBounces', glassBouncesPatch], ['motionJitter', motionJitterPatch],
  ['cloud', cloudPatch], ['gaussians', gaussianPatch], ['wool', woolPatch], ['soap', soapPatch], ['edges', edgesPatch],
  ['glassShadow', glassShadowPatch], ['caustics', causticsPatch], ['nanGuard', nanGuardPatch], ['rayOffset', rayOffsetPatch],
  ['adaptive', adaptivePatch], ['textureLod', textureLodPatch], ['curves', curvesPatch], ['lightPasses', lightPassesPatch], ['scatterWalk', scatterWalkPatch],
];

// The walk inside scattering media (megakernel): its ray test, light sample and shadow test only when a material scatters
// (the library's own feature SUBSURFACE, a superset – GLTFShadingModel.detectFeatures; nothing else sets medium.subsurface).
// After the patches whose anchors are in the block
function scatterWalkPatch() {
  return {
    name: 'rindr-scatter-walk',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').split('?')[0].endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const block = /\n(\t+)if \( medium\.subsurface != 0u \) \{\n[\s\S]*?\n\1\}\n/g;
      const found = code.match(block);
      if (found?.length !== 1 || !found[0].includes('walkMediumStepFn') || !/\bifFeature\b[^;]*from/.test(code)) this.error('rindr-scatter-walk: the subsurface walk not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      return { code: code.replace(block, m => `\n\${ ifFeature( 'SUBSURFACE' )/* wgsl */\`${m}\` }\n`), map: null };
    },
  };
}

export default defineConfig({
  // Sub directory on the server: BASE_PATH=/rindr/ npm run build (default: domain root).
  // All runtime paths use import.meta.env.BASE_URL or are relative.
  base: process.env.BASE_PATH || '/',
  // parallel test builds (e.g. OUT_DIR=dist/agents/x BASE_PATH=/agents/x/): output folder, default dist/
  outDir: process.env.OUT_DIR || './dist',
  // Public origin for absolute og:image / og:url links: SITE_URL in .env or the shell
  // (without it the social-preview tags use relative paths, which most crawlers ignore).
  site: process.env.SITE_URL || fileEnv.SITE_URL || undefined,
  server: {
    host: true,
    port: 4321,
    headers: isolationHeaders,
  },
  vite: {
    plugins: [tailwindcss(), threeCompileStatePatch(), threeComputeDisposePatch(), ...PT_PATCHES.map(([, patch]) => patch())],
    server: { headers: isolationHeaders },
    preview: { headers: isolationHeaders },
    worker: { format: 'es' },
    // bundle analysis: SOURCEMAP=1 npm run build → bytes per source module from the maps (notes/architecture.md "Bundle and lazy loading")
    build: {
      // NOMINIFY=1: readable names in stack traces and profiles (debugging only)
      ...(process.env.NOMINIFY ? { minify: false } : {}),
      sourcemap: !!process.env.SOURCEMAP,
      rolldownOptions: {
        onLog(level, log, handler) {
          // three-mesh-bvh/webgpu re-exports closestPointToTriangle from two modules (WGSL and TSL version);
          // the bundler drops the ambiguous name – nothing here imports it through the index
          if (log.code === 'NAMESPACE_CONFLICT' && log.message.includes('three-mesh-bvh')) return;
          handler(level, log);
        },
      },
    },
    define: { __APP_VERSION__: JSON.stringify(appVersion()) },
    optimizeDeps: {
      // These packages create workers via `new URL(..., import.meta.url)` –
      // pre-bundling would break the relative worker paths.
      exclude: ['three-mesh-bvh', 'three-gpu-pathtracer'],
    },
  },
});
