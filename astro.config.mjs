// @ts-check
import { ported } from './src/scripts/pt-ported.js';
import { defineConfig } from 'astro/config';
import { loadEnv } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

// Kernel features (src/scripts/kernel-features.js): the code of a feature is marked, the kernel is built with the
// features the scene needs (featureTag drops the rest) – otherwise: the library's code it replaced (or nothing)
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
// Camera rays from far away (Nov. 2026, user: "zoomed far out the picture looks extremely low-res"): the library builds
// each camera ray from one matrix (world × inverse projection) – zoomed out the camera stood ~40 000 units from the
// origin with far / near ≈ 10⁶ (the far plane grows with the orbit distance, near does not), and in 32 bit the far
// point carried the camera position times the error of its tiny w: directions off by several pixels – jagged edges,
// lumpy shapes, the same at any sample count. Here the matrix has no translation (rays relative to the camera, the w
// error then only scales the point along its own ray) and the camera position is added afterwards. Fails loudly if the
// library changed – check on every update. pt-guides.js does the same for its rays.
function cameraRayPatch() {
  return {
    name: 'rindr-camera-ray',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/shims/PhysicalCameraShim.js')) return null;
      const matrix = 'invViewProjectionMatrix.value.multiplyMatrices( this.matrixWorld, this.projectionMatrixInverse );';
      const base = '*ray = ${ ndcToCameraRay }( ndc, ${ invViewProjectionMatrix } );';
      if (code.split(matrix).length !== 2 || code.split(base).length !== 2) this.error('rindr-camera-ray: camera matrix / base ray not found exactly once in PhysicalCameraShim.js (three-gpu-pathtracer changed?)');
      code = code.replace(matrix, () => 'invViewProjectionMatrix.value.multiplyMatrices( __rindrRotation.copy( this.matrixWorld ).setPosition( 0, 0, 0 ), this.projectionMatrixInverse );');
      code = code.replace(base, () => base + '\n\t\t\tray.origin += ( ${ cameraWorldMatrix } * vec4f( 0.0, 0.0, 0.0, 1.0 ) ).xyz;');
      return { code: code + '\nconst __rindrRotation = new Matrix4();\n', map: null };
    },
  };
}

// A patch's regions /*@if:feature*/ … /*@endif*/ (in a .patch.wgsl, for patches that are not ported yet): kept as a
// rindrFeature region while the feature's patch is ported, else dropped (its names are not imported then)
const featureRegions = (text, feature, keep) => text.replace(new RegExp(`/\\*@if:${feature}\\*/([\\s\\S]*?)/\\*@endif\\*/`, 'g'),
  (_, inner) => (keep ? gate(feature, inner) : ''));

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
      once(anchor, (m, tab) => `\n${tab}` + gate('ground', featureRegions(readFileSync(SHADOW_CATCHER_PATCH, 'utf8'), 'caustics', ported('caustics')), m.slice(1 + tab.length)));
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

// Patches three-gpu-pathtracer against main-thread stalls when switching to HQ (fails loudly if the library
// changed – check on every update):
// - environment importance sampling: EquirectHdrInfoNode.updateFrom takes the table computed in a worker
//   (src/scripts/env-cdf.js) instead of computing it on the main thread
// - the render size follows RINDR's HiDPI reduction (sizeFactor)
// - no timing of its own (0.0.28 resolves the compute timestamps RINDR reads), no restored frame budget on reset
// (0.0.28 fixed the other two itself: TextureCache hashed a fresh clone's uuid, `Source` → `TextureSource`)
const ENV_CDF_MODULE = fileURLToPath(new URL('./src/scripts/env-cdf.js', import.meta.url));
function pathTracerPerfPatch() {
  return {
    name: 'rindr-pathtracer-perf',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const replaceOnce = (from, to, name) => {
        if (code.split(from).length !== 2) this.error(`rindr-pathtracer-perf: "${from.trim()}" not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, () => to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/EquirectHdrInfoNode.js')) {
        replaceOnce('super.updateFrom( envMap );', 'if ( ! __applyEnvCdf( this, envMap ) ) super.updateFrom( envMap );', 'EquirectHdrInfoNode.js');
        return { code: `import { applyEnvCdf as __applyEnvCdf } from ${JSON.stringify(ENV_CDF_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/PathTracerBackend.js')) {
        // 0.0.28 times its updates when the renderer tracks timestamps and resolves the compute queries itself – RINDR
        // reads them (pathtracer.js _readTimestamps: megakernel and photon dispatches); two readers would take each
        // other's queries
        replaceOnce('const timed = renderer.backend.trackTimestamp && ! this._timingFrame;', 'const timed = false;   // RINDR: own timing (pathtracer.js _readTimestamps)', 'PathTracerBackend.js');
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/WebGPUPathTracer.js')) {
        // 0.0.28 saves the frame budget once the first pixels finish and puts it back on every reset (for its own
        // adaptive budget) – that overwrote RINDR's (pathtracer.js _adapt, the motion budget): only with its own on
        replaceOnce('if ( this._fullFrameBudget === null && maxSamples > 0 && samples.max >= maxSamples ) {', 'if ( this.adaptiveFrameBudget && this._fullFrameBudget === null && maxSamples > 0 && samples.max >= maxSamples ) {', 'WebGPUPathTracer.js');
        // size sync with RINDR's HiDPI reduction (pathtracer.js sizeFactor)
        replaceOnce('renderScale * _resolution.x', 'renderScale * ( this.sizeFactor ?? 1 ) * _resolution.x', 'WebGPUPathTracer.js');
        replaceOnce('renderScale * _resolution.y', 'renderScale * ( this.sizeFactor ?? 1 ) * _resolution.y', 'WebGPUPathTracer.js');
        return { code, map: null };
      }
      return null;
    },
  };
}

// Texture atlas of three-gpu-pathtracer (AtlasTexture.js): the table of texture placements (textureInfo) goes to the
// shader as a uniform array whose size three.js fixes when the pipeline is built (setScene). Textures added later
// (assigning a material with new maps, node graph maps baked afterwards) had no slot in the buffer – materials read
// stale/empty placements, i.e. the wrong part of the atlas (tiles swapped, black/white stripes of another map; user
// report Oct. 2026, HQ only). The table is padded to a fixed capacity (256, grows in powers of two); pathtracer.js
// rebuilds the scene if it ever grows beyond what the pipeline was built with.
function atlasCapacityPatch() {
  return {
    name: 'rindr-atlas-capacity',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/AtlasTexture.js')) return null;
      const from = `\t\tif ( info.length === 0 ) {

\t\t\tinfo.push( new Vector4( 0, 0, 0, 0 ) );

\t\t}`;
      if (code.split(from).length !== 2) this.error('rindr-atlas-capacity: textureInfo padding not found exactly once in AtlasTexture.js (three-gpu-pathtracer changed?)');
      return {
        code: code.replace(from, () => `\t\t// RINDR: fixed capacity (uniform array size is fixed when the pipeline is built)
\t\tthis.capacity = Math.max( this.capacity || 256, 2 ** Math.ceil( Math.log2( Math.max( info.length, 1 ) ) ) );
\t\twhile ( info.length < this.capacity ) info.push( new Vector4( 0, 0, 0, 0 ) );`),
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

// Material stand-ins in three-gpu-pathtracer (src/scripts/pt-stand-in.js, RindrMaterial in toon.js – fails loudly if
// the library changed, check on every update): the material packing reads userData.ptStandIn over each material.
// - subsurface look: translucent share as rough transmission, gloss as clearcoat, colour absorbed over the
//   distance travelled inside. A random walk in the megakernel looked good but took 2–5× the render time of plain
//   plastic (Oct. 2026) – the user chose this fast approximation instead.
// - glowing marble (marble.js): flag in the unused fogVolume field (ptVolume 2), colour/scale/intensity in the
//   sheen/iridescence fields (off for these materials); the megakernel adds the glow seen through a front face
//   (MARBLE_WGSL in marble-pt.js, same function as the raster view) as emission. Wavefront kernels: no glow.
const PT_STAND_IN_MODULE = fileURLToPath(new URL('./src/scripts/pt-stand-in.js', import.meta.url));
const MARBLE_MODULE = fileURLToPath(new URL('./src/scripts/materials/marble-pt.js', import.meta.url));
const MARBLE_EMISSION = `
						// RINDR glowing marble (marble.js): the veins inside, seen through the front face
						if ( materialInfo.fogVolume == 2 && hitResult.side > 0.0 ) {

							let mbOrigin = ( objectInfo.inverseMatrixWorld * vec4f( vertexData.position.xyz, 1.0 ) ).xyz;
							let mbDir = normalize( ( objectInfo.inverseMatrixWorld * vec4f( ray.direction, 0.0 ) ).xyz );
							let mbCos = saturate( abs( dot( hitResult.normal, ray.direction ) ) );
							let mbFresnel = 0.04 + 0.96 * pow( 1.0 - mbCos, 5.0 );
							let mbGlow = \${ __MARBLE }( mbOrigin, mbDir, materialInfo.sheenColor, materialInfo.sheenRoughness, materialInfo.iridescenceThicknessMinimum, \${ rand1 }( 150u ) );
							resultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * mbGlow * ( 1.0 - mbFresnel ), bounce, clampDirect, clampIndirect ), 0.0 );

						}

`;
function ptStandInPatch() {
  return {
    name: 'rindr-pt-stand-in',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-pt-stand-in: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        // kernel features (kernel-features.js): what the materials need, collected while their data is packed
        replaceOnce('// features.reset();', () => '__kernelFeatures.begin();');
        replaceOnce('const m = materials[ i ];', () => 'const m = __kernelFeatures.see( __ptStandIn( materials[ i ] ), materials[ i ] );');
        replaceOnce(/\n(\t+)this\.getRootObject\(\)\.traverse\( o => \{\n/, (m, tab) => `\n${tab}__kernelFeatures.shown.clear();${m}${tab}\t__kernelFeatures.object( o );\n`);
        replaceOnce(/(intArray\[ index \+\+ \] = Number\( m\.transparent \);\n\t+intArray\[ index \+\+ \] = )0;/, (_, head) => `${head}getField( m, 'ptVolume', 0 );`);
        return { code: `import { ptStandIn as __ptStandIn } from ${JSON.stringify(PT_STAND_IN_MODULE)};\n`
          + `import { kernelFeatures as __kernelFeatures } from ${JSON.stringify(KERNEL_FEATURES_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        replaceOnce(/\n(\t+)\/\/ emission, clamped at the depth of the segment that found it/, m => '\n' + gate('marble', MARBLE_EMISSION) + m.slice(1));
        return { code: `import { MARBLE_WGSL as __MARBLE } from ${JSON.stringify(MARBLE_MODULE)};\n` + code, map: null };
      }
      return null;
    },
  };
}

// OpenPBR in the path tracer (docs/material-format.md, Oct. 2026): what three-gpu-pathtracer's material does not cover
// yet – coat IOR (fixed 1.5 there) and coat colour (OpenPBR coat_color: tints everything below the coat), the metal
// edge tint after OpenPBR's F82-tint model with specular_color (Schlick before; white = exactly Schlick, so every
// existing material looks as before). The new material fields sit in padding slots of the packed struct (coat IOR
// after clearcoatNormalMap, coat colour before the map transforms) – size and layout stay. Diffuse roughness (EON),
// dispersion, specular colour, anisotropy, thin film IOR/thickness the library reads already (material-manager.js
// sets them). Fails loudly if the library changed.
const F82_CONDUCTOR = `
	fn conductorFresnel( VdotH: f32, f0: vec3f, specular: vec3f ) -> vec3f {

		// OpenPBR F82-tint: Schlick, pulled towards specular × Schlick at mu = 1/7 (the "82°" point)
		let mu = abs( VdotH );
		let schlick = schlickFresnelVec( mu, f0, vec3f( 1 ) );
		let muBar = 1.0 / 7.0;
		let schlickBar = schlickFresnelVec( muBar, f0, vec3f( 1 ) );
		let b = schlickBar * ( vec3f( 1.0 ) - specular );
		let w = mu * pow( 1.0 - mu, 6.0 ) / ( muBar * pow( 1.0 - muBar, 6.0 ) );
		return clamp( schlick - w * b, vec3f( 0.0 ), vec3f( 1.0 ) );

	}
`;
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
// OpenPBR inputs as maps where the library has no slot (node graph → RindrMaterial, raster: toon.js): base diffuse
// roughness, coat colour / IOR / darkening, transmission colour / depth – struct fields (rindr-medium), packing and
// sampling below
const OPENPBR_MAPS = ['diffuseRoughnessMap', 'coatColorMap', 'coatIorMap', 'coatDarkeningMap', 'attenuationColorMap', 'attenuationDistanceMap'];
const openPbrMapSample = (tab, key, apply) => `${tab}if ( material.${key} != -1 ) {\n\n`
  + `${tab}\tlet texel = sampleTexel( ( material.${key}Transform * vec3f( getUvFromChannel( vertexData, material.${key} ), 1.0 ) ).xy, material.${key}, 0 );\n`
  + `${tab}\t${apply}\n\n${tab}}\n`;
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
        // material struct: into the padding (float after the int at offset 22; three floats before the mat3 at 72)
        replaceOnce(/\n(\t)clearcoatNormalMap: 'int',\n/, (m, tab) => `${m}${tab}coatIor: 'float',\n`);
        replaceOnce(/\n(\t)anisotropyMap: 'int',\n/, (m, tab) => `${m}${tab}coatColorR: 'float',\n${tab}coatColorG: 'float',\n${tab}coatColorB: 'float',\n`);
        // surface record
        replaceOnce(/\n(\t)clearcoatRoughness: 'f32',\n/, (m, tab) => `${m}${tab}coatIor: 'f32',\n${tab}coatColor: 'vec3f',\n${tab}coatDarkening: 'f32',\n${tab}coatAlpha: 'vec2f',\n${tab}fuzzWeight: 'f32',\n`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        replaceOnce(/(intArray\[ index \+\+ \] = getTexture\( m, 'clearcoatNormalMap' \);\n\t+)index \+\+; \/\/ because of vec2 alignment/,
          (_, head) => `${head}floatArray[ index ++ ] = getField( m, 'coatIor', 1.5 ); // rindr-openpbr (was padding)`);
        replaceOnce(/(intArray\[ index \+\+ \] = getTexture\( m, 'anisotropyMap' \);\n(\t+))index \+\+; \/\/ padding for mat3 alignment\n\t+index \+\+;\n\t+index \+\+;/,
          (_, head, tab) => `${head}// rindr-openpbr: coat colour (was padding)\n${tab}floatArray[ index ++ ] = m.coatColor ? m.coatColor.r : 1.0;\n`
            + `${tab}floatArray[ index ++ ] = m.coatColor ? m.coatColor.g : 1.0;\n${tab}floatArray[ index ++ ] = m.coatColor ? m.coatColor.b : 1.0;`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        // the absorption on leaving a volume from the surface record (per pixel transmission colour / depth maps)
        // instead of the material's constants
        replaceOnce('${ transmissionAttenuationFunc }( hitResult.dist, materialInfo.attenuationColor, materialInfo.attenuationDistance )',
          () => '${ transmissionAttenuationFunc }( hitResult.dist, surface.attenuationColor, surface.attenuationDistance )');
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js')) {
        // base_diffuse_roughness per pixel: × the map's red channel (three.js r187 raster: the same)
        replaceOnce(/\n(\t+)surf\.diffuseRoughness = material\.diffuseRoughness;\n/, (m, tab) => m
          + openPbrMapSample(tab, 'diffuseRoughnessMap', 'surf.diffuseRoughness *= texel.r;'));
        replaceOnce(/\n(\t+)surf\.clearcoat = clearcoat;\n/, (m, tab) => `${m}${tab}surf.coatIor = max( material.coatIor, 1.0 );\n`
          + `${tab}surf.coatColor = vec3f( material.coatColorR, material.coatColorG, material.coatColorB );\n`
          + `${tab}surf.coatDarkening = material.coatDarkening;\n`
          // per pixel (node graph maps, RindrMaterial): colour and darkening multiply, the IOR map carries 0..1 = 1.0..3.0
          + openPbrMapSample(tab, 'coatColorMap', 'surf.coatColor *= texel.rgb;')
          + openPbrMapSample(tab, 'coatIorMap', 'surf.coatIor = 1.0 + 2.0 * texel.r;')
          + openPbrMapSample(tab, 'coatDarkeningMap', 'surf.coatDarkening *= texel.r;'));
        // OpenPBR transmission_color / transmission_depth per pixel: × the attenuation colour / distance
        replaceOnce(/\n(\t+)surf\.attenuationDistance = material\.attenuationDistance;\n/, (m, tab) => m
          + openPbrMapSample(tab, 'attenuationColorMap', 'surf.attenuationColor *= texel.rgb;')
          + openPbrMapSample(tab, 'attenuationDistanceMap', 'surf.attenuationDistance *= max( texel.r, 1e-3 );'));

        // OpenPBR coat_roughness_anisotropy: alpha_t = r² sqrt( 2 / ( 1 + ( 1 - a )² ) ), alpha_b = ( 1 - a ) alpha_t
        replaceOnce(/\n(\t+)surf\.clearcoatRoughness = clamp\( clearcoatRoughness, minRoughness, 1\.0 \);\n/, (m, tab) => `${m}`
          + `${tab}// strength and direction: the material's, per pixel × its map (RG direction turns the rotation, B strength)\n`
          + `${tab}var coatA = clamp( material.coatAnisotropy, 0.0, 1.0 );\n`
          + `${tab}var coatDir = vec2f( cos( material.coatAnisotropyRotation ), sin( material.coatAnisotropyRotation ) );\n`
          + `${tab}if ( material.coatAnisotropyMap != -1 ) {\n\n`
          + `${tab}\tlet coatUv = material.coatAnisotropyMapTransform * vec3f( getUvFromChannel( vertexData, material.coatAnisotropyMap ), 1.0 );\n`
          + `${tab}\tlet coatTex = sampleTexel( coatUv.xy, material.coatAnisotropyMap, 0 );\n`
          + `${tab}\tlet coatMd = coatTex.rg * 2.0 - vec2f( 1.0 );\n`
          + `${tab}\tcoatA *= coatTex.b;\n`
          + `${tab}\tif ( length( coatMd ) > EPSILON ) {\n\n`
          + `${tab}\t\tlet d = normalize( coatMd );\n`
          + `${tab}\t\tcoatDir = vec2f( coatDir.x * d.x - coatDir.y * d.y, coatDir.y * d.x + coatDir.x * d.y );\n\n`
          + `${tab}\t}\n\n`
          + `${tab}}\n`
          + `${tab}let coatAlphaT = min( surf.clearcoatRoughness * surf.clearcoatRoughness * sqrt( 2.0 / ( 1.0 + ( 1.0 - coatA ) * ( 1.0 - coatA ) ) ), 1.0 );\n`
          + `${tab}surf.coatAlpha = vec2f( coatAlphaT, max( ( 1.0 - coatA ) * coatAlphaT, 1e-4 ) );\n`);
        // the coat's frame along its own tangent (OpenPBR geometry_coat_tangent: the surface tangent turned by the
        // coat's rotation) – before, an arbitrary frame around the coat normal (isotropic, so it did not matter)
        replaceOnce('surf.clearcoatBasis = getBasisFromNormal( surf.clearcoatNormal );', () => `surf.clearcoatBasis = getBasisFromNormal( surf.clearcoatNormal );
		if ( coatA > 0.0 && length( vertexData.tangent.xyz ) > 0.0 && vertexData.tangent.w != 0.0 ) {

			let cn = surf.clearcoatNormal;
			let ct = normalize( vertexData.tangent.xyz - cn * dot( cn, vertexData.tangent.xyz ) );
			let cb = cross( cn, ct ) * vertexData.tangent.w;
			let cd = coatDir;
			surf.clearcoatBasis = mat3x3f( ct * cd.x + cb * cd.y, cb * cd.x - ct * cd.y, cn );

		}`);
        replaceOnce(/\n\tfn conductorFresnel\( VdotH: f32, f0: vec3f, specular: vec3f \) -> vec3f \{\n[\s\S]*?\n\t\}\n/, () => F82_CONDUCTOR);
        // the fuzz weight alone: a node graph drives it through sheenColorMap (weight × the map's strongest channel)
        replaceOnce(/\n(\t+)surf\.sheenColor = sheenColor;\n/, (m, tab) => `${m}${tab}let fuzzBase = max( max( material.sheenColor.r, material.sheenColor.g ), material.sheenColor.b );\n`
          + `${tab}surf.fuzzWeight = material.sheen * select( 1.0, clamp( max( max( sheenColor.r, sheenColor.g ), sheenColor.b ) / max( fuzzBase, 1e-4 ), 0.0, 1.0 ), fuzzBase > 1e-4 );\n`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/sheen.wgsl.js')) {
        replaceOnce(/\n\/\/ See Section 5, Layering[^\n]*\n(?:\/\/[^\n]*\n)*export const sheenAlbedoScalingFunc[\s\S]*$/, () => '\n' + readFileSync(FUZZ_PATCH, 'utf8'));
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/materials/GltfCompliantMaterial.js')) {
        replaceAll('${ iorToF0Func }( 1.5 )', '${ iorToF0Func }( surf.coatIor )', 2);
        replaceOnce('surf.clearcoatRoughness, 1.5 )', 'surf.clearcoatRoughness, surf.coatIor )');
        replaceAll('${ CLEARCOAT_IOR }', 'surf.coatIor', 2);
        replaceOnce(/\n(\t+)attenuation \*= 1\.0 - surf\.clearcoat \* clearcoatFresnelEnergySS;\n/, (m, tab) => `${m}${tab}// rindr-openpbr: what lies below goes through the coat's colour\n${tab}attenuation *= mix( vec3f( 1.0 ), surf.coatColor, surf.clearcoat );\n` + COAT_DARKENING(tab));
        replaceAll('vec2( clearcoatAlpha )', 'surf.coatAlpha', 3);
        replaceOnce('${ this.conductorFresnel }( ctx.VdotH, surf.color, vec3f( 1.0 ) )', '${ this.conductorFresnel }( ctx.VdotH, surf.color, surf.specularColor )');
        // OpenPBR: the fuzz on top of the coat (glTF: under it) – the sheen block moves in front of the coat's; what lies
        // below × (1 − weight × E( view )) instead of the reciprocal albedo scaling with the fuzz colour
        const sheenBlock = /\n(\t+)\/\/ sheen\n\t+if \( NdotL > 0\.0 && surf\.sheen > 0\.0 \) \{\n[\s\S]*?\n\1\}\n/;
        const block = code.match(sheenBlock);
        if (!block) this.error('rindr-openpbr: sheen block not found in GltfCompliantMaterial.js (three-gpu-pathtracer changed?)');
        replaceOnce(sheenBlock, '\n');
        replaceOnce(/\n(\t+)\/\/ clearcoat\n(\t+)if \( NdotL > 0\.0 && surf\.clearcoat > 0\.0 \) \{\n/, m => block[0].replace('// sheen', '// sheen (rindr-openpbr: OpenPBR fuzz, on top)') + m.slice(1));
        replaceOnce('attenuation *= mix( 1.0, ${ sheenAlbedoScalingFunc }( ctx.V, ctx.L, surf ), surf.sheen );', 'attenuation *= 1.0 - surf.fuzzWeight * ${ sheenAlbedoScalingFunc }( ctx.V, ctx.L, surf );');
        // the coat lies over the base's relief (normal map: flakes, grain): whether it reflects is decided by its own
        // normal, not the base's – before, a light below the tilted base normal switched the coat off and its samples
        // there were dropped; its half vector from its own view and light (the shared one is the refraction half vector
        // for directions below the base)
        replaceOnce('if ( NdotL > 0.0 && surf.clearcoat > 0.0 ) {', 'if ( surf.clearcoat > 0.0 ) {');
        replaceOnce('let Hc = normalize( toClearcoatMat * ctx.H );', 'let Hc = normalize( Vc + Lc );');
        replaceOnce(/\n(\t+)result \+= surf\.clearcoat \* clearcoatFresnel \* clearcoatSpecular;\n/, (m, tab) => `\n${tab}if ( Lc.z > 0.0 && NdotVc > 0.0 ) {\n\n${tab}\tresult += surf.clearcoat * clearcoatFresnel * clearcoatSpecular;\n\n${tab}}\n`);
        replaceOnce('let whClearcoat = normalize( toClearcoatMat * wh );', 'let whClearcoat = normalize( woClearcoat + wiClearcoat );');
        replaceOnce(/\n(\t+)var isDead = false;\n/, (m, tab) => `${m}${tab}var rindrCoatLobe = false;   // rindr-openpbr: a coat sample above the coat\n`);
        replaceOnce(/\n(\t+)wi = normalize\( surf\.normalInvBasis \* surf\.clearcoatBasis \* wiCoat \);\n/, (m, tab) => `${m}${tab}rindrCoatLobe = wiCoat.z > 0.0;\n`);
        replaceOnce('let invalid = isDead || ( ! isTransmissionLobe && wi.z <= 0.0 );', 'let invalid = isDead || ( ! isTransmissionLobe && ! rindrCoatLobe && wi.z <= 0.0 );');
        // bsdfEvalPdf multiplies the whole BSDF by the cosine to the base's normal – the coat's share needs its own
        // (the base's relief otherwise dimmed the coat at every tilted flake edge): pre-scaled by cos_coat / cos_base
        replaceOnce('let clearcoatSpecular = ${ this.specularBrdf }( Vc, Lc, Hc, surf.coatAlpha ) * clearcoatBoost;',
          'let clearcoatSpecular = ${ this.specularBrdf }( Vc, Lc, Hc, surf.coatAlpha ) * clearcoatBoost * ( max( Lc.z, 0.0 ) / max( abs( NdotL ), 1e-4 ) );');
        return { code, map: null };
      }
      return null;
    },
  };
}

// Scattering media (src/scripts/materials/medium.js, docs/material-format.md – fails loudly if the library changed,
// check on every update): OpenPBR transmission_scatter and subsurface in the accurate mode as a real homogeneous medium
// inside the mesh – a random walk in the megakernel (medium-walk.patch.wgsl, kernel feature 'medium').
// - material struct: scattering coefficient (per world unit), anisotropy, tint flag appended after the last map
//   transform (the struct grows by 8 floats; the absorption stays in attenuationColor / attenuationDistance)
// - surface record: transmissionTint – the colour the glass lobe tints with: the base colour as before, white for
//   subsurface (its colour comes from the medium; the base colour belongs to the diffuse share)
// - megakernel: the walk on back-face hits; no absorption of the library on stretches it handled; no light sample on
//   the exit face after scattering (the events' light samples carry that light already)
const MEDIUM_WALK_PATCH = fileURLToPath(new URL('./src/scripts/medium-walk.patch.wgsl', import.meta.url));
function mediumPatch() {
  return {
    name: 'rindr-medium',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-medium: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js')) {
        replaceOnce(/\n(\t)anisotropyMapTransform: 'mat3',\n/, (m, tab) => `${m}${tab}// rindr-medium\n${tab}mediumScatter: 'vec3',\n${tab}mediumAnisotropy: 'float',\n${tab}mediumTint: 'float',\n`
          + `${tab}// rindr-openpbr (in the medium's padding): coat darkening, anisotropy, rotation (radians)\n${tab}coatDarkening: 'float',\n${tab}coatAnisotropy: 'float',\n${tab}coatAnisotropyRotation: 'float',\n`
          + `${tab}// rindr-openpbr: the coat's anisotropy map (RG direction, B strength – swirl marks) + its transform\n${tab}coatAnisotropyMap: 'int',\n${tab}coatPad0: 'float',\n${tab}coatPad1: 'float',\n${tab}coatPad2: 'float',\n${tab}coatAnisotropyMapTransform: 'mat3',\n`
          + `${tab}// rindr-openpbr: OpenPBR maps without a slot in the library (OPENPBR_MAPS) – index + padding + transform each\n`
          + OPENPBR_MAPS.map(k => `${tab}${k}: 'int',\n${tab}${k}Pad0: 'float',\n${tab}${k}Pad1: 'float',\n${tab}${k}Pad2: 'float',\n${tab}${k}Transform: 'mat3',\n`).join(''));
        replaceOnce(/\n(\t)clearcoatRoughness: 'f32',\n/, (m, tab) => `${m}${tab}transmissionTint: 'vec3f',\n`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        replaceOnce(/\n(\t+)index \+= writeTextureMatrixToArray\( m, 'anisotropyMap', floatArray, index \);\n/, (m, tab) => `${m}
${tab}// rindr-medium: scattering coefficient, anisotropy, tint flag (+ padding to the struct's alignment)
${tab}const rindrScatter = getField( m, 'mediumScatter', null );
${tab}floatArray[ index ++ ] = rindrScatter ? rindrScatter.r : 0.0;
${tab}floatArray[ index ++ ] = rindrScatter ? rindrScatter.g : 0.0;
${tab}floatArray[ index ++ ] = rindrScatter ? rindrScatter.b : 0.0;
${tab}floatArray[ index ++ ] = getField( m, 'mediumAnisotropy', 0.0 );
${tab}floatArray[ index ++ ] = getField( m, 'mediumTint', 0.0 );
${tab}// rindr-openpbr: coat darkening, anisotropy, rotation (in the struct's former padding)
${tab}floatArray[ index ++ ] = getField( m, 'coatDarkening', 0.0 );
${tab}floatArray[ index ++ ] = getField( m, 'coatAnisotropy', 0.0 );
${tab}floatArray[ index ++ ] = getField( m, 'coatAnisotropyRotation', 0.0 );
${tab}// rindr-openpbr: the coat's anisotropy map + its transform
${tab}intArray[ index ++ ] = getTexture( m, 'coatAnisotropyMap' );
${tab}index += 3;
${tab}index += writeTextureMatrixToArray( m, 'coatAnisotropyMap', floatArray, index );
${tab}// rindr-openpbr: OpenPBR maps without a slot in the library (OPENPBR_MAPS) + their transforms
${OPENPBR_MAPS.map(k => `${tab}intArray[ index ++ ] = getTexture( m, '${k}' );\n${tab}index += 3;\n${tab}index += writeTextureMatrixToArray( m, '${k}', floatArray, index );\n`).join('')}`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js')) {
        replaceOnce(/\n(\t+)surf\.clearcoat = clearcoat;\n/, (m, tab) => `${m}${tab}surf.transmissionTint = mix( surf.color, vec3f( 1.0 ), material.mediumTint );\n`);
        // the glass lobe's share (0.0.28: the tint per crossing of a volume is √colour, as in common path tracers)
        replaceOnce('let transmissionTint = select( sqrt( surf.color ), surf.color, surf.thinWall );', () => 'let transmissionTint = select( sqrt( surf.transmissionTint ), surf.transmissionTint, surf.thinWall );');
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/materials/GltfCompliantMaterial.js')) {
        // evaluation and sampling of the glass lobe: our tint instead of the base colour (white for subsurface)
        const from = 'let transmissionTint = select( sqrt( surf.color ), surf.color, surf.thinWall );';
        if (code.split(from).length !== 3) this.error(`rindr-medium: ${from} not found twice in ${name} (three-gpu-pathtracer changed?)`);
        code = code.split(from).join('let transmissionTint = select( sqrt( surf.transmissionTint ), surf.transmissionTint, surf.thinWall );');
        return { code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      replaceOnce(/\n(\t+)var transparentBounce = 0u;/, (m, tab) => `${m}\n${tab}var mdScattered = false;\n${tab}var mdPassed = false;\n${tab}var mdNoLight = false;\n${tab}var mdEvents = 0u;`);
      replaceOnce(/\n\t+materialInfo\.opacity \*= objectInfo\.color\.a;\n/, m => m + gate('medium', readFileSync(MEDIUM_WALK_PATCH, 'utf8')));
      replaceOnce('if ( hitResult.side < 0.0 && materialInfo.transmission > 0.0 && ! segmentInMedium ) {', () => 'if ( hitResult.side < 0.0 && materialInfo.transmission > 0.0 && ! segmentInMedium && ! mdPassed ) {');
      replaceOnce(/(\/\/ next event estimation: choose one light or the environment by its estimated\n\t+\/\/ contribution\n\t+)if \( misEnabled != 0u \) \{/,
        (_, head) => `${head}if ( misEnabled != 0u && ! mdNoLight ) {`);
      return { code, map: null };
    },
  };
}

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

// Glowing meshes as lights (src/scripts/emitters.js – fails loudly if the library changed): next event estimation
// towards a point on a glowing triangle at every surface (shadow ray through the glass shadows: a //@glass-shadow marker,
// rindr-glass-shadow fills it in – so this plugin runs before it), MIS-weighted with the library's power heuristic; a path
// that hits a glowing surface gets the matching weight (area density from the material record – emitterAreaPdf). A
// caustic path (refraction after a rough bounce) hitting it counts nothing while the glass shadows are transparent – the
// light sample through the glass brings that light (like the lamps); with caustics the photons (rindr-caustics). Kernel
// feature 'emitters'.
const EMITTERS_MODULE = fileURLToPath(new URL('./src/scripts/emitters.js', import.meta.url));
function emittersPatch() {
  return {
    name: 'rindr-emitters',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const emissionLine = 'let emission = ${ clampPathContributionFunc }( throughputColor * surface.emission, bounce, clampDirect, clampIndirect );';
      if (code.split(emissionLine).length !== 2) this.error('rindr-emitters: emission value not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      const from = /\n(\t+)resultColor \+= vec4f\( emission, 0\.0 \);\n/;
      if ((code.match(new RegExp(from.source, 'g')) || []).length !== 1) this.error('rindr-emitters: emission line not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      const tab = (code.match(from) || [])[1] ?? '\t\t\t\t\t\t';
      // a path hitting a glowing surface: weighted against next event estimation from the vertex it left
      code = code.replace(emissionLine, () => gate('emitters', `var emMis = 1.0;
${tab}if ( \${ __EM_NEE }() && any( surface.emission > vec3f( 0.0 ) ) ) {

${tab}\tif ( misEnabled != 0u && bounce > 0u ) {

${tab}\t\tlet emCos = abs( dot( ray.direction, hitResult.normal ) );
${tab}\t\tlet emPdf = \${ __EM_PDF }( materialInfo.emissive * materialInfo.emissiveIntensity ) * hitResult.dist * hitResult.dist / max( emCos, 1e-8 );
${tab}\t\temMis = \${ misHeuristicFn }( bsdfPdf, emPdf );

${tab}\t}
${tab}\tif ( gsCaustic && \${ __GS.mode } == 1u ) {

${tab}\t\temMis = 0.0;

${tab}\t}

${tab}}
${tab}let emission = \${ clampPathContributionFunc }( throughputColor * surface.emission * emMis, bounce, clampDirect, clampIndirect );`, emissionLine));
      // next event estimation towards a glowing triangle
      code = code.replace(from, m => m + gate('emitters', `
${tab}// RINDR glowing meshes (emitters.js): a point on a glowing triangle (picked ∝ power), its light through the glass shadows
${tab}if ( \${ __EM_NEE }() && misEnabled != 0u && materialInfo.matte == 0 && ! surface.volumeParticle ) {

${tab}\tlet emR = \${ rand3 }( 241u );
${tab}\tlet emI = \${ __EM_PICK }( emR );
${tab}\tlet emA = \${ __EM.table }[ emI * 4u ];
${tab}\tlet emB = \${ __EM.table }[ emI * 4u + 1u ];
${tab}\tlet emC = \${ __EM.table }[ emI * 4u + 2u ];
${tab}\tvar emU = emR.y;
${tab}\tvar emV = emR.z;
${tab}\tif ( emU + emV > 1.0 ) {

${tab}\t\temU = 1.0 - emU;
${tab}\t\temV = 1.0 - emV;

${tab}\t}
${tab}\tlet emTo = emA.xyz + emB.xyz * emU + emC.xyz * emV - vertexData.position.xyz;
${tab}\tlet emD2 = dot( emTo, emTo );
${tab}\tlet emDist = sqrt( emD2 );
${tab}\tlet emDir = emTo / max( emDist, 1e-20 );
${tab}\tlet emFace = - dot( emDir, normalize( cross( emB.xyz, emC.xyz ) ) );
${tab}\tlet emCos = select( select( max( 0.0, emFace ), max( 0.0, - emFace ), emA.w == 1.0 ), abs( emFace ), emA.w == 2.0 );
${tab}\tif ( emCos > 0.0 && emDist > 0.0 ) {

${tab}\t\tlet emPdf = emB.w / max( \${ __EM.total }, 1e-30 ) * emD2 / emCos;
${tab}\t\tlet emEval = \${ bsdfEvalPdfFn }( view, emDir, surface );
${tab}\t\tif ( emEval.pdf > 0.0 && emPdf > 0.0 ) {

${tab}\t\t\tlet emMax = emDist * ( 1.0 - 2e-4 );   // stops short of the glowing triangle (it is geometry – a hit on it would block)
${tab}\t\t\t//@glass-shadow vertexData.position.xyz | emDir | emMax | hitResult.normal | bounce == 0u
` + gate('caustics', `${tab}\t\t\tif ( ( ( gsGlass && surface.transmission <= 0.5 ) || ( gsRough && \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, materialInfo.matte != 0 ) ) ) && \${ __CA_EMI }() ) {

${tab}\t\t\t\tgsShadow = vec3f( 0.0 );

${tab}\t\t\t}
`) + `${tab}\t\t\tif ( any( gsShadow > vec3f( 0.0 ) ) ) {

${tab}\t\t\t\tlet emDirect = throughputColor * \${ __EM.table }[ emI * 4u + 3u ].xyz * emEval.color * select( \${ misHeuristicFn }( emPdf, emEval.pdf ), 1.0, gsGlass ) * gsShadow / emPdf;
${tab}\t\t\t\tresultColor += vec4f( \${ clampPathContributionFunc }( emDirect, bounce + 1u, clampDirect, clampIndirect ), 0.0 );

${tab}\t\t\t}

${tab}\t\t}

${tab}\t}

${tab}}
`));
      return { code: `import { EMITTERS as __EM, EMITTER_NEE as __EM_NEE, EMITTER_PDF_PLACEHOLDER, EMITTER_PICK as __EM_PICK } from ${JSON.stringify(EMITTERS_MODULE)};\n`.replace('EMITTER_PDF_PLACEHOLDER', 'EMITTER_AREA_PDF as __EM_PDF') + code, map: null };
    },
  };
}

// Glass shadows (src/scripts/glass-shadow.js): shadow rays through glass (next event estimation + shadow catcher), the
// colour fringe, and no caustic paths while that is on (fails loudly if the library changed – check on every update).
const GLASS_SHADOW_MODULE = fileURLToPath(new URL('./src/scripts/glass-shadow.js', import.meta.url));
const CAUSTICS_MODULE = fileURLToPath(new URL('./src/scripts/caustics.js', import.meta.url));
const GLASS_SHADOW_PATCH = fileURLToPath(new URL('./src/scripts/glass-shadow.patch.wgsl', import.meta.url));
function glassShadowPatch() {
  return {
    name: 'rindr-glass-shadow',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      // kernel features: without glass and volumes in the scene a plain occlusion test (every hit blocks – what the
      // snippet does then as well)
      const snippet = ({ origin, dir, maxDist, normal, primary }) => gate('glass,volume,gaussians', readFileSync(GLASS_SHADOW_PATCH, 'utf8')
        .replace(/\$ORIGIN/g, origin).replace(/\$DIR/g, dir).replace(/\$MAXDIST/g, maxDist)
        .replace(/\$NORMAL/g, normal).replace(/\$PRIMARY/g, primary), `
											var gsShadow = vec3f( 1.0 );
											var gsGlass = false;
											{

												var gsRay: \${ rayStruct };
												gsRay.origin = \${ offsetRayOriginFunc }( ${origin}, ${dir}, ${normal} );
												gsRay.direction = ${dir};
												gsRay.maxDist = ${maxDist};
												var gsHit: \${ raycastOutput };
												if ( \${ raycastFirstHitFn }( gsRay, &gsHit ) ) {

													gsShadow = vec3f( 0.0 );

												}

											}
`) + gate('gaussians', `
											// traced Gaussian splats (gaussian-pt.js): the light passing them on the way
											if ( \${ __GX.on } > 0.5 ) {

												gsShadow *= \${ __GX.transmittance }( ${origin}, ${dir}, ${maxDist}, u32( \${ rand1 }( 214u ) * 4294967040.0 ) );

											}
`) + '\n';
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-glass-shadow: ${from} not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      // markers of other patches: shadow catcher (shadow-catcher.patch.wgsl, rindr-shadow-catcher) and the light samples
      // of the volume walk (volume-walk.patch.wgsl, rindr-cloud), the traced Gaussians, the medium walk
      // (medium-walk.patch.wgsl, rindr-medium) and the glowing meshes (rindr-emitters) – all inserted before this plugin
      const markers = /\n\t*\/\/@glass-shadow ([^\n]+)/g;
      if ((code.match(markers) || []).length !== 5) this.error('rindr-glass-shadow: expected 5 //@glass-shadow markers in PathTracerMegaKernel.js (shadow catcher, volume walk, traced Gaussians, medium walk, glowing meshes)');
      code = code.replace(markers, (_, args) => {
        const [origin, dir, maxDist, normal, primary] = args.split('|').map(a => a.trim());
        return '\n' + snippet({ origin, dir, maxDist, normal, primary });
      });
      // next event estimation: transmitted light instead of a plain occlusion test; through glass the full weight
      // (the bsdf-sampled counterpart is a caustic path, not counted, see below)
      // (three-gpu-pathtracer 0.0.27: its own shadow ray test hits both sides – ours keeps the first-hit test of
      // 0.0.26 with the material's side; shadowHit stays declared)
      replaceOnce(/\n(\t+)var shadowHit: \$\{ raycastOutput \};\n\t+let occluded = \$\{ raycastShadowFn \}\( shadowRay, &shadowHit \);\n\t+if \( ! occluded \) \{/,
        (_, tab) => `\n${tab}var shadowHit: \${ raycastOutput };\n` + snippet({ origin: 'vertexData.position.xyz', dir: 'lightRec.direction', maxDist: 'shadowRay.maxDist', normal: 'hitResult.normal', primary: 'bounce == 0u' })
          // caustics (caustics.js): the light of the lamps (types 0–4) and of the environment (type 5, while it sends
          // photons) through glass – on surfaces (not glass) – and off a mirror reached after a rough bounce comes from
          // the photons
          + gate('caustics', `${tab}if ( ( ( gsGlass && surface.transmission <= 0.5 ) || ( gsRough && \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, materialInfo.matte != 0 ) ) ) && \${ __CA_COV }( lightRec.lightType != 5, lightRec.lightType == 5 ) ) {\n\n${tab}\tgsShadow = vec3f( 0.0 );\n\n${tab}}\n`) + '\n'
          + `${tab}if ( any( gsShadow > vec3f( 0.0 ) ) ) {`);
      // (0.0.28: shadowHit.skippedOcclusion / occlusion – faces of objects hidden from shadow rays and partially
      // transparent surfaces of the library's shadow test – stay 0 with ours)
      replaceOnce('let isMISWeighted = ${ isMISWeightLightFn }( lightRec.lightType ) && bounce + 1u < maxBounces;',
        () => 'let isMISWeighted = ${ isMISWeightLightFn }( lightRec.lightType ) && bounce + 1u < maxBounces && ! gsGlass;');
      replaceOnce('let directLight = throughputColor * lightRec.emission * evalRec.color * misWeight * ( 1.0 - shadowHit.occlusion ) / lightPdf;',
        () => 'let directLight = throughputColor * lightRec.emission * evalRec.color * misWeight * ( 1.0 - shadowHit.occlusion ) * gsShadow / lightPdf;');
      // caustic paths: a refraction after a rough bounce (low pdf, not transmissive) – their light/environment hit is
      // dropped while glass shadows are transparent; with caustics also a reflection off a mirror (caustics.js
      // causticMirror – the photons reflect there; checked first: a slightly rough mirror's own sample is no rough bounce)
      replaceOnce(/\n(\t+)var transparentBounce = 0u;/, (m, tab) => `${m}\n${tab}var gsRough = false;\n${tab}var gsCaustic = false;`);
      replaceOnce(/\n(\t+)minPdf = min\( minPdf, scatterRec\.pdf \);/, (m, tab) => `${m}\n\n`
        // (and a smooth reflection off glass – the photons reflect there by Fresnel)
        + gate('caustics', `${tab}if ( \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, materialInfo.matte != 0 ) ) {\n\n${tab}\tgsCaustic = gsCaustic || gsRough;\n\n${tab}} else if ( \${ __CA_ON }() && gsRough && materialInfo.transmission > 0.5 && ! scatterRec.isTransmissive && scatterRec.pdf >= 4.0 ) {\n\n${tab}\tgsCaustic = true;\n\n${tab}} else `, `${tab}`)
        + `if ( ! scatterRec.isTransmissive && scatterRec.pdf < 4.0 ) {\n\n${tab}\tgsRough = true;\n${tab}\tgsCaustic = false;\n\n${tab}} else if ( scatterRec.isTransmissive && gsRough ) {\n\n${tab}\tgsCaustic = true;\n\n${tab}}`);
      const drop = '( gsCaustic && ${ __GS.mode } != 0u )';   // transparent (1) and caustics (2)
      replaceOnce('let contribution = ${ clampPathContributionFunc }( environment, bounce, clampDirect, clampIndirect );',
        () => `let contribution = select( \${ clampPathContributionFunc }( environment, bounce, clampDirect, clampIndirect ), vec3f( 0.0 ), ${drop} );`);
      replaceOnce('lightHits += ${ clampPathContributionFunc }( lightRec.emission * throughputColor * misWeight, bounce, clampDirect, clampIndirect );',
        () => `lightHits += select( \${ clampPathContributionFunc }( lightRec.emission * throughputColor * misWeight, bounce, clampDirect, clampIndirect ), vec3f( 0.0 ), ${drop} );`);
      // __GX (traced Gaussians) is imported by rindr-gaussians, which runs before
      return { code: `import { GLASS_SHADOW as __GS } from ${JSON.stringify(GLASS_SHADOW_MODULE)};\nimport { CAUSTICS_IRRADIANCE as __CA_IRR, CAUSTICS_COVERS as __CA_COV, CAUSTICS_MIRROR as __CA_MIR, CAUSTICS_EMITTER as __CA_EMI, CAUSTICS_ACTIVE as __CA_ON } from ${JSON.stringify(CAUSTICS_MODULE)};\n` + code, map: null };
    },
  };
}

// Until rindr-glass-shadow is ported (update to three-gpu-pathtracer 0.0.30, docs/pathtracer.md): its markers in the
// shadow catcher and the traced Gaussians (//@glass-shadow origin | direction | light distance | normal | primary) become
// the library's own shadow test – getShadowRay (stops short of the light) and raycastShadow (partially transparent
// surfaces and fog let light through; glass blocks) – plus the traced Gaussians' transmittance; gsGlass stays false. The
// path flags the glass shadows keep (gsRough, gsCaustic: rough bounce, caustic path) are declared and unused.
function glassShadowStubPatch() {
  return {
    name: 'rindr-glass-shadow-stub',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const markers = /\n(\t*)\/\/@glass-shadow ([^\n]+)/g;
      const expected = (ported('shadowCatcher') ? 1 : 0) + (ported('gaussians') ? 1 : 0);
      if ((code.match(markers) || []).length !== expected) this.error(`rindr-glass-shadow-stub: expected ${expected} //@glass-shadow markers in PathTracerMegaKernel.js (shadow catcher, traced Gaussians)`);
      code = code.replace(markers, (_, tab, args) => {
        const [origin, dir, maxDist, normal] = args.split('|').map(a => a.trim());
        return `
${tab}var gsShadow = vec3f( 1.0 );
${tab}let gsGlass = false;
${tab}var gsRay: \${ rayStruct };
${tab}\${ getShadowRayFn }( ${origin}, ${normal}, ${dir}, ${maxDist}, &gsRay );
${tab}var gsHit: \${ raycastOutput };
${tab}if ( \${ raycastShadowFn }( gsRay, &gsHit ) ) {

${tab}	gsShadow = vec3f( 0.0 );

${tab}} else {

${tab}	gsShadow = \${ getShadowTransmittanceFn }( gsHit.fogDepth, gsHit.occlusion );

${tab}}
` + (ported('gaussians') ? `${tab}` + gate('gaussians', `
${tab}// traced Gaussian splats (gaussian-pt.js): the light passing them on the way
${tab}if ( \${ __GX.on } > 0.5 && any( gsShadow > vec3f( 0.0 ) ) ) {

${tab}	gsShadow *= \${ __GX.transmittance }( gsRay.origin, gsRay.direction, gsRay.maxDist, u32( \${ rand1 }( 214u ) * 4294967040.0 ) );

${tab}}
`) : '');
      });
      const decl = /\n(\t+)var alphaDepth = 0u;/;
      if ((code.match(new RegExp(decl.source, 'g')) || []).length !== 1) this.error(`rindr-glass-shadow-stub: ${decl} not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)`);
      code = code.replace(decl, (m, tab) => `${m}\n${tab}var gsRough = false;\n${tab}var gsCaustic = false;`);
      return { code: withRindrFeature(code), map: null };
    },
  };
}

// Caustics (src/scripts/caustics.js, photons: caustics-kernel.js – fails loudly if the library changed): where a path
// hits a surface (not glass, not a mirror, not the shadow catcher – that one in shadow-catcher.patch.wgsl) the
// irradiance of the photons there, through the surface's BSDF towards its normal. The light of the lamps and the HDRI
// through glass / off mirrors is not counted by the path tracer (rindr-glass-shadow). Kernel feature 'caustics' (glass + caustics
// mode). Runs after rindr-glass-shadow (its import brings __CA_IRR).
function causticsPatch() {
  return {
    name: 'rindr-caustics',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const from = /\n(\t+)resultColor \+= vec4f\( emission, 0\.0 \);\n/;
      if ((code.match(new RegExp(from.source, 'g')) || []).length !== 1) this.error('rindr-caustics: emission line not found exactly once in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      // the emission of a glowing mesh reached over a caustic path: from the photons (caustics-kernel.js) – 0 here
      // (both forms of the line: plain and with the MIS weight of rindr-emitters)
      const emissionLine = /let emission = (\$\{ clampPathContributionFunc \}\( throughputColor \* surface\.emission( \* emMis)?, bounce, clampDirect, clampIndirect \));/g;
      if ((code.match(emissionLine) || []).length !== 2) this.error('rindr-caustics: emission values (plain + rindr-emitters) not found in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      code = code.replace(emissionLine, (m, value) => gate('caustics', `let emission = select( ${value}, vec3f( 0.0 ), gsCaustic && \${ __CA_EMI }() );`, m));
      code = code.replace(from, (m, tab) => m + gate('caustics', `
${tab}// RINDR caustics (caustics.js): the photons' irradiance here (cell by the geometric normal – the photons' side),
${tab}// through the BSDF towards the shading normal
${tab}if ( materialInfo.matte == 0 && surface.transmission <= 0.5 && ! \${ __CA_MIR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, false ) ) {

${tab}\tlet caE = \${ __CA_IRR }( vertexData.position.xyz, hitResult.normal, \${ rand2 }( 233u ) );
${tab}\tif ( any( caE > vec3f( 0.0 ) ) ) {

${tab}\t\tlet caEval = \${ bsdfEvalPdfFn }( view, surface.normal, surface );
${tab}\t\tresultColor += vec4f( \${ clampPathContributionFunc }( throughputColor * caEval.color * caE, bounce + 1u, clampDirect, clampIndirect ), 0.0 );

${tab}\t}

${tab}}
`));
      return { code, map: null };
    },
  };
}

// Glass split (src/scripts/glass-split.js – fails loudly if the library changed, check on every update): at the first
// glass hits of the camera ray (entry and exit face) the reflection is traced as a path of its own instead of being
// picked by chance.
// - GltfCompliantMaterial.bsdfSample: the lobe random number is stratified at the end of the reflection side
//   (GLASS_SPLIT.mode / share)
// - megakernel: an outer loop runs the bounce loop again for each stored reflection ray (small stack); every variable
//   of a path (incl. those of other patches: glass shadow, shadow catcher, glass/film bounces) is declared anew inside it.
//   Runs after rindr-glass-shadow (takes over gsRough for the reflection).
const GLASS_SPLIT_MODULE = fileURLToPath(new URL('./src/scripts/glass-split.js', import.meta.url));
const GLASS_SPLIT_STRATA = `
				// RINDR glass split (glass-split.js): split point = end of the reflection side – clearcoat, specular and
				// the reflected share of the glass lobe at the microfacet of directionUV (the same one the glass lobe uses)
				if ( \${ __SPLIT.mode } != 0u ) {

					let rsAlphaB = surf.roughness * surf.roughness;
					let rsAlpha = vec2( mix( rsAlphaB, 1.0, surf.anisotropy * surf.anisotropy ), rsAlphaB );
					let rsWh = \${ ggxDirectionFunc }( wo, rsAlpha, directionUV );
					let rsFresnel = \${ this.transmissionFresnel }( select( dot( wo, rsWh ), wo.z, surf.thinWall ), surf );
					let rsSplit = cdfSpecular + ( cdfTransmission - cdfSpecular ) * rsFresnel.reflectProbability;
					\${ __SPLIT.share } = select( 0.0, rsSplit / cdfTotal, cdfTotal > 0.0 );
					if ( \${ __SPLIT.mode } == 3u ) {

						return result;

					}
					let rsU = lobeSample / max( cdfTotal, 1e-30 );
					lobeSample = select( rsSplit + rsU * ( cdfTotal - rsSplit ), rsU * rsSplit, \${ __SPLIT.mode } == 1u );

				}
`;
const GLASS_SPLIT_SCATTER = `
						// RINDR glass split (glass-split.js): glass hit on the camera ray's chain of refractions (up to
						// \${ __SPLIT_MAX } per pixel – entry and exit face) – the reflection stratum goes onto the stack as a path
						// of its own, this path continues with the refraction stratum; each weighted by its stratum's width
						var rsWeight = 1.0;
						if ( rsSplits < \${ __SPLIT_MAX }u && isFullyTransmissive && surface.transmission > 0.0 && \${ __SPLIT.enabled } != 0u ) {

							\${ __SPLIT.mode } = 3u;
							_ = \${ bsdfSampleFn }( view, surface );
							let rsShare = \${ __SPLIT.share };
							\${ __SPLIT.mode } = 0u;
							if ( rsShare > 1e-4 && rsShare < 0.9999 ) {

								rsSplits ++;
								\${ __SPLIT.mode } = 1u;
								let rsRefl = \${ bsdfSampleFn }( view, surface );
								if ( ! \${ isTerminatingScatterFunc }( rsRefl ) ) {

									var rsRay: \${ rayStruct };
									rsRay.origin = \${ offsetRayOriginFunc }( vertexData.position.xyz, rsRefl.direction, hitResult.normal );
									rsRay.direction = rsRefl.direction;
									rsRay.maxDist = 0.0;
									rsRays[ rsTop ] = rsRay;
									rsThroughputs[ rsTop ] = throughputColor * rsRefl.color / rsRefl.pdf * rsShare;
									rsPdfs[ rsTop ] = rsRefl.pdf;
									rsMinPdfs[ rsTop ] = min( minPdf, rsRefl.pdf );
									rsWavelengths[ rsTop ] = dispersionWavelength;
									rsRough[ rsTop ] = gsRough || ( ! rsRefl.isTransmissive && rsRefl.pdf < 4.0 );
									rsCounts[ rsTop ] = vec4u( bounce + 1u, transparentBounce, glassBounce, filmBounce );
									rsTop ++;

								}
								\${ __SPLIT.mode } = 2u;
								rsWeight = 1.0 - rsShare;

							}

						}
						var scatterRec = \${ bsdfSampleFn }( view, surface );
						\${ __SPLIT.mode } = 0u;
						scatterRec.color *= rsWeight;
`;
// most splits per pixel sample: entry and exit face of a glass body (each adds a path)
const GLASS_SPLIT_MAX = 2;
function glassSplitPatch() {
  return {
    name: 'rindr-glass-split',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-glass-split: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      const head = `import { GLASS_SPLIT as __SPLIT } from ${JSON.stringify(GLASS_SPLIT_MODULE)};\nconst __SPLIT_MAX = ${GLASS_SPLIT_MAX};\n`;
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/materials/GltfCompliantMaterial.js')) {
        replaceOnce(/\n(\t+)let lobeSample = (\$\{ rand1 \}\( \$\{ RNG_INDEX_SCATTER_TYPE \} \) \* cdfTotal;\n\t+let directionUV = \$\{ rand2 \}\( \$\{ RNG_INDEX_SCATTER_DIRECTION \} \);\n)/,
          (_, tab, rest) => `\n${tab}var lobeSample = ${rest}` + GLASS_SPLIT_STRATA);
        return { code: `import { GLASS_SPLIT as __SPLIT } from ${JSON.stringify(GLASS_SPLIT_MODULE)};\n` + code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      // the library's auxiliary image variables move in front of the outer loop (below)
      replaceOnce(/\n\t+var auxFound = false;\n\t+var auxAlbedo = vec3f\( 0\.0 \);\n\t+var auxNormal = vec3f\( 0\.0 \);\n/, () => '\n');
      // outer loop: each pass declares every path variable anew, a pass from the stack then takes over its reflection
      replaceOnce(/\n(\t+)var resultColor = vec4f\( 0, 0, 0, 1 \);\n/, (m, tab) => `${m}
${tab}// RINDR glass split (glass-split.js): reflections at glass hits, traced after this path (stack)
${tab}var rsRays: array<\${ rayStruct }, \${ __SPLIT_MAX }>;
${tab}var rsThroughputs: array<vec3f, \${ __SPLIT_MAX }>;
${tab}var rsPdfs: array<f32, \${ __SPLIT_MAX }>;
${tab}var rsMinPdfs: array<f32, \${ __SPLIT_MAX }>;
${tab}var rsWavelengths: array<f32, \${ __SPLIT_MAX }>;
${tab}var rsRough: array<bool, \${ __SPLIT_MAX }>;
${tab}var rsCounts: array<vec4u, \${ __SPLIT_MAX }>;   // first bounce, transparent, glass and film bounces
${tab}var rsTop = 0u;
${tab}var rsSplits = 0u;
${tab}var rsFrom = 0u;   // bounce the pass starts with (0 = the camera ray)
${tab}// the denoiser's auxiliary images (0.0.28): written after the passes – declared outside them (moved from below)
${tab}var auxFound = false;
${tab}var auxAlbedo = vec3f( 0.0 );
${tab}var auxNormal = vec3f( 0.0 );
${tab}for ( var rsPass = 0u; rsPass <= \${ __SPLIT_MAX }u; rsPass ++ ) {
`);
      replaceOnce(/\n(\t+)for \( var bounce = 0u; bounce < maxBounces \+ glassBounce \+ filmBounce; bounce \+\+ \) \{/, (m, tab) => `
${tab}if ( rsPass > 0u ) {

${tab}\trsTop --;
${tab}\tray = rsRays[ rsTop ];
${tab}\ttraceOrigin = ray.origin;   // 0.0.28: the traversal start (alpha passes move only it)
${tab}\trayStart = 0.0;
${tab}\tmediumScattered = false;
${tab}\tthroughputColor = rsThroughputs[ rsTop ];
${tab}\tbsdfPdf = rsPdfs[ rsTop ];
${tab}\tminPdf = rsMinPdfs[ rsTop ];
${tab}\tisFullyTransmissive = false;
${tab}\tdispersionWavelength = rsWavelengths[ rsTop ];
${tab}\tgsRough = rsRough[ rsTop ];
${tab}\trsFrom = rsCounts[ rsTop ].x;
${tab}\ttransparentBounce = rsCounts[ rsTop ].y;
${tab}\tglassBounce = rsCounts[ rsTop ].z;
${tab}\tfilmBounce = rsCounts[ rsTop ].w;

${tab}}
${tab}for ( var bounce = rsFrom; bounce < maxBounces + glassBounce + filmBounce; bounce ++ ) {`);
      replaceOnce(/\n(\t+)let scatterRec = \$\{ bsdfSampleFn \}\( view, surface \);\n/, m => gate('glass', GLASS_SPLIT_SCATTER, m));
      replaceOnce(/\n(\t+)let nextSampleCount = sampleCount \+ 1;/, (m, tab) => `
${tab}\tif ( rsTop == 0u ) {

${tab}\t\tbreak;

${tab}\t}

${tab}}
${m}`);
      return { code: head + code, map: null };
    },
  };
}

// Light passes (src/scripts/light-passes.js – fails loudly if the library changed, check on every update): every
// contribution to a sample also goes into the pass of its source (light slot, environment, background, emission) and of
// its kind (diffuse, reflection, refraction after the first scatter – before it: emission / background seen directly),
// plus the shadow pass – in a second variant of the kernel's shader (the normal one stays unchanged; setLightPasses()
// switches). Everything per pixel in the bucket buffer (light-passes.js). Runs last: after rindr-glass-split (its stack
// carries the kind of a reflection path) and rindr-nan-guard (the passes see the sample before the guard replaces it).
// - GltfCompliantMaterial: bsdfLobes (a copy of bsdfEval keeping the lobe kinds apart) in its data for the kernel
// - megakernel: lpOn / lpB (this pixel in the bucket buffer), lpSplit (the path has scattered: its kind weights are stored)
const LIGHT_PASSES_MODULE = fileURLToPath(new URL('./src/scripts/light-passes.js', import.meta.url));
// pass indices as in light-passes.js (PASS)
const LP = { ENV: 4, BG: 5, EMISSION: 6, DIFFUSE: 7, DIRECT_EMISSION: 10, DIRECT_BG: 11, SHADOW: 12, TRANSPARENCY: 13, LAST_LIGHT: 3 };
// the share of the background a contribution of it carries (transparency pass – alpha = 1 − the sum)
const lpT = (tab, value) => `
${tab}if ( lpOn ) {

${tab}	\${ __LP_ADD }( lpB, ${LP.TRANSPARENCY}u, ${value} );

${tab}}`;
const LP_MIRROR_T = '\${ __LP_GET3 }( lpB, \${ __LP.SLOT.MT }u )';
// one-hot kind weights (diffuse, reflection, refraction)
const lpKind = k => `array<vec3f, 3>( ${[0, 1, 2].map(i => `vec3f( ${i === k ? 1 : 0}.0 )`).join(', ')} )`;
// kind weights of the lobes for a direction (bsdfLobes, added to the material by this plugin)
const lpLobes = dir => `\${ __LP_RATIO }( \${ bsdfLobesFn }( view, ${dir}, surface ) )`;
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
  return `
${tab}if ( lpOn ) {

${tab}\tlet lpC = ${sign}( ${value} );
${tab}\t\${ __LP_ADD }( lpB, ${src}, lpC );
${kinds}

${tab}}`;
}
const lpClear = tab => `
${tab}if ( lpOn ) {

${tab}\t\${ __LP_CLEAR }( lpB );

${tab}}`;
// the first scatter of the path: its kind from now on
const lpClassify = (tab, weights) => `
${tab}if ( lpOn && ! lpSplit ) {

${tab}\t${lpSetW('W', weights)}
${tab}\tlpSplit = true;

${tab}}`;
const lpLightSlot = index => `select( min( ${index}, ${LP.LAST_LIGHT}u ), ${LP.ENV}u, envActive && ${index} == lightsCount )`;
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
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/materials/GltfCompliantMaterial.js')) {
        // bsdfLobes( worldWo, worldWi, surf ): the value of each lobe kind for a direction – a copy of bsdfEval that keeps
        // them apart (only called while passes render; recording them inside bsdfEval cost ~7 % with the passes off)
        const start = code.indexOf('this._bsdfEvalFunc = wgslTagFn/* wgsl */`');
        const end = code.indexOf('`;', start);
        if (start < 0 || end < 0) this.error('rindr-light-passes: bsdfEval not found in GltfCompliantMaterial.js (three-gpu-pathtracer changed?)');
        let lobes = code.slice(start, end + 2).replace('this._bsdfEvalFunc', 'const lpEvalLobes');
        const swap = (from, to) => {
          if (lobes.split(from).length !== 2) this.error(`rindr-light-passes: ${from} not found exactly once in bsdfEval (three-gpu-pathtracer changed?)`);
          lobes = lobes.replace(from, () => to);
        };
        swap('fn bsdfEval( ctx: ${ bxdfContextStruct }, surf: ${ surfaceRecordStruct } ) -> vec3f {', 'fn bsdfEvalLobes( ctx: ${ bxdfContextStruct }, surf: ${ surfaceRecordStruct } ) -> array<vec3f, 3> {');
        swap('var result = vec3f( 0.0 );', 'var result = vec3f( 0.0 );\n\t\t\t\tvar lobes = array<vec3f, 3>( vec3f( 0.0 ), vec3f( 0.0 ), vec3f( 0.0 ) );');
        swap('return result;', 'return lobes;');
        const lobe = (statement, k) => swap(statement, `{ let lpE = ${statement.slice('result += '.length, -1)}; result += lpE; lobes[ ${k} ] += lpE; }`);
        lobe('result += surf.clearcoat * clearcoatFresnel * clearcoatSpecular;', 1);
        lobe('result += attenuation * surf.sheen * ${ sheenColorFunc }( ctx.V, ctx.L, ctx.H, surf );', 0);
        lobe('result += ( 1.0 - surf.metalness ) * surf.transmission * refraction * transmissionTint;', 2);   // tint: rindr-medium + √colour per crossing (0.0.28)
        lobe('result += attenuation * ( 1.0 - surf.metalness ) * surf.transmission * reflection;', 1);
        lobe('result += attenuation * mix( ( 1.0 - surf.transmission ) * dielectric, metallic, surf.metalness );', 1);
        lobe('result += attenuation * diffuse;', 0);
        // the half vector as bsdfEvalPdf builds it; delta transmission (matched IOR) has no value there: all refraction
        const method = `
	// RINDR light passes (astro.config.mjs, rindr-light-passes): lobe kinds for a direction – diffuse, reflection, refraction
	getBsdfLobesNode() {

		if ( this._bsdfLobesNode ) return this._bsdfLobesNode;
		${lobes}
		this._bsdfLobesNode = wgslTagFn/* wgsl */\`

			fn bsdfLobes( worldWo: vec3f, worldWi: vec3f, surf: \${ surfaceRecordStruct } ) -> array<vec3f, 3> {

				let wo = normalize( surf.normalInvBasis * worldWo );
				let wi = normalize( surf.normalInvBasis * worldWi );
				let isTransmission = wi.z < 0.0;
				if ( isTransmission && \${ isMatchedIorFunc }( surf.eta ) ) {

					return array<vec3f, 3>( vec3f( 0.0 ), vec3f( 0.0 ), vec3f( 1.0 ) );

				}
				var wh: vec3f;
				if ( ! isTransmission ) {

					wh = normalize( wo + wi );

				} else if ( surf.thinWall ) {

					wh = normalize( wo + vec3f( wi.xy, - wi.z ) );

				} else {

					wh = normalize( wi + wo * surf.eta );
					wh *= sign( wh.z );

				}
				var ctx: \${ bxdfContextStruct };
				ctx.V = wo;
				ctx.L = wi;
				ctx.H = wh;
				ctx.VdotH = saturate( dot( wo, wh ) );
				return \${ lpEvalLobes }( ctx, surf );

			}

		\`;
		return this._bsdfLobesNode;

	}

	getData() {

		return { ...super.getData(), bsdfLobes: this.getBsdfLobesNode() };

	}
`;
        const close = code.lastIndexOf('\n}');
        if (close < 0) this.error('rindr-light-passes: class end not found in GltfCompliantMaterial.js');
        code = code.slice(0, close) + '\n' + method + code.slice(close);
        return { code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      const head = `import { LIGHT_PASSES as __LP, LOBE_RATIO_WGSL as __LP_RATIO, LP_ADD_WGSL as __LP_ADD, LP_ADD_KINDS_WGSL as __LP_KINDS, LP_GET_W_WGSL as __LP_GETW, LP_SET_W_WGSL as __LP_SETW, LP_CLEAR_WGSL as __LP_CLEAR, LP_END_WGSL as __LP_END, LP_MSRC_WGSL as __LP_MSRC, LP_SET_MSRC_WGSL as __LP_SETMSRC, LP_GET3_WGSL as __LP_GET3, LP_SET3_WGSL as __LP_SET3 } from ${JSON.stringify(LIGHT_PASSES_MODULE)};\n`;
      // a second variant of the kernel's shader with the passes – the normal one stays as it is (with the passes in it,
      // cold compile took ~25 s instead of ~12 s): built and compiled on the first render with passes, setLightPasses()
      // switches (the parameters – uniforms, buffers, scene data – are shared)
      const open = 'const shader = wgslTagFn/* wgsl */`';
      const close = '`;\n\n\t\tsuper( shader( params ) );';
      const from = code.indexOf(open), to = code.indexOf(close, from);
      if (from < 0 || to < 0) this.error('rindr-light-passes: kernel shader not found in PathTracerMegaKernel.js (three-gpu-pathtracer changed?)');
      const module = code;
      code = module.slice(from + open.length, to);
      // the pixel's block; this sample's passes from 0
      replaceN(/\n(\t+)var resultColor = vec4f\( 0, 0, 0, 1 \);\n/, (m, tab) => `${m}
${tab}// RINDR light passes (light-passes.js): this pixel's block of the bucket buffer
${tab}let lpPixel = ( targetDimensions.y - 1u - indexUV.y ) * targetDimensions.x + indexUV.x;
${tab}let lpOn = \${ __LP.enabled } != 0u && lpPixel < \${ __LP.capacity };
${tab}let lpB = lpPixel;${lpClear(tab)}
`);
      // per path (pass of the glass split's outer loop); a stacked reflection path takes its kind from the stack
      replaceN(/\n(\t+)var filmBounce = 0u;\n/, (m, tab) => `${m}${tab}var lpSplit = false;\n`);
      replaceN(/\n(\t+)filmBounce = rsCounts\[ rsTop \]\.w;\n/, (m, tab) => `${m}${tab}lpSplit = true;
${tab}if ( lpOn ) {

${tab}\t\${ __LP_SETW }( lpB, \${ __LP.SLOT.W }u, \${ __LP_GETW }( lpB, \${ __LP.SLOT.SW }u + rsTop * 9u ) );

${tab}}
`);
      replaceN(/\n(\t+)rsCounts\[ rsTop \] = vec4u\( bounce \+ 1u, transparentBounce, glassBounce, filmBounce \);\n/, (m, tab) => `${m}${tab}if ( lpOn ) {

${tab}\tif ( lpSplit ) {

${tab}\t\t\${ __LP_SETW }( lpB, \${ __LP.SLOT.SW }u + rsTop * 9u, ${lpW('W')} );

${tab}\t} else {

${tab}\t\t\${ __LP_SETW }( lpB, \${ __LP.SLOT.SW }u + rsTop * 9u, ${lpLobes('rsRefl.direction')} );

${tab}\t}

${tab}}
`);
      replaceN(/\n(\t+)scatterRec\.color \*= rsWeight;\n/, (m, tab) => `${m}${lpClassify(tab, lpLobes('scatterRec.direction'))}\n`);
      // shadow catcher: ground reflection counted ahead / taken back, the ground, its mirror and bounce rays
      replaceN(/\n(\t+)resultColor -= vec4f\( scMirrorBg, 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, '${ __LP_MSRC }( lpB )', 'scMirrorBg', { sign: '-', mirror: true })}${lpT(tab, `- ${LP_MIRROR_T}`)}`);
      replaceN(/(scMirrorBg = scBase \* scSurf\.x \* scScale;\n)(\t+)(resultColor \+= vec4f\( scMirrorBg, 0\.0 \);)/, (m, before, tab, add) => `${before}${tab}if ( lpOn ) {

${tab}\t\${ __LP_SETMSRC }( lpB, select( ${LP.ENV}u, ${LP.BG}u, bounce == 0u ) );
${tab}\t\${ __LP_SET3 }( lpB, \${ __LP.SLOT.MT }u, select( vec3f( 0.0 ), scShadow * scSurf.z * scSurf.x * scScale, bounce == 0u ) );
${tab}\tif ( lpSplit ) {

${tab}\t\t${lpSetW('MW', lpW('W'))}

${tab}\t} else {

${tab}\t\t${lpSetW('MW', lpKind(1))}

${tab}\t}

${tab}}
${tab}${add}${lpAdd(tab, '${ __LP_MSRC }( lpB )', 'scMirrorBg', { mirror: true })}${lpT(tab, LP_MIRROR_T)}`);
      replaceN(/(if \( scMirrorTaken \) \{\n\n)(\t+)(resultColor \+= vec4f\( scMirrorBg, 0\.0 \);)/, (m, before, tab, add) => `${before}${tab}${add}${lpAdd(tab, '${ __LP_MSRC }( lpB )', 'scMirrorBg', { mirror: true })}${lpT(tab, LP_MIRROR_T)}`, 2);   // volume walk + the box of traced Gaussians (rindr-gaussians)
      // camera ray on the ground: added to what lies in front (traced Gaussians, volumes – × throughput), the passes too
      replaceN(/\n(\t+)resultColor = vec4f\( resultColor\.rgb \+ scBase \* \( 1\.0 - scSurf\.x \), 1\.0 \);/, (m, tab) => `${m}${lpAdd(tab, `${LP.BG}u`, 'scBase * ( 1.0 - scSurf.x )', { direct: LP.DIRECT_BG })}
${tab}if ( lpOn ) {

${tab}\t\${ __LP_ADD }( lpB, ${LP.SHADOW}u, scBg.rgb * scSurf.z * ( 1.0 - scSurf.x ) * max( vec3f( 1.0 ) - scShadow, vec3f( 0.0 ) ) * throughputColor );

${tab}}${lpT(tab, 'scShadow * scSurf.z * ( 1.0 - scSurf.x ) * throughputColor')}`);
      replaceN(/\n(\t+)resultColor \+= vec4f\( scBase \* \( 1\.0 - scSurf\.x \), 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, `${LP.ENV}u`, 'scBase * ( 1.0 - scSurf.x )', { direct: LP.DIRECT_BG })}`);
      replaceN(/\n(\t+)throughputColor \*= scSurf\.x \* scScale;/, (m, tab) => `${m}${lpClassify(tab, lpKind(1))}`);
      replaceN(/\n(\t+)throughputColor \*= scAlbedo \* [^\n]*/, (m, tab) => `${m}${lpClassify(tab, lpKind(0))}`);
      // volumes: a scattering event is a diffuse first scatter; baked splat colour and glow count as emission
      replaceN(/\n(\t+)vmScattered = true;/, (m, tab) => `${m}${lpClassify(tab, lpKind(0))}`);
      const wrap = (line, src, options) => replaceN(new RegExp(`\\n(\\t+)${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), (m, tab) => {
        const value = line.slice('resultColor += vec4f( '.length, -', 0.0 );'.length);
        return `\n${tab}{\n\n${tab}\tlet lpV = ${value};\n${tab}\tresultColor += vec4f( lpV, 0.0 );${lpAdd(`${tab}\t`, src, 'lpV', options)}\n\n${tab}}`;
      });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * vmSc, bounce, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIRECT_EMISSION });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __SPLAT.glow }, bounce, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIRECT_EMISSION });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( vmDirect, bounce + 1u, clampDirect, clampIndirect ), 0.0 );', lpLightSlot('vmLightIndex'), { direct: LP.DIFFUSE });
      // scattering media (rindr-medium): the path's kind comes from the surface it entered through (glass lobe)
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( mdDirect, bounce + 1u, clampDirect, clampIndirect ), 0.0 );', lpLightSlot('mdLightIndex'), { direct: LP.DIFFUSE });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * mbGlow * ( 1.0 - mbFresnel ), bounce, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIRECT_EMISSION });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * gxSeg.rgb, bounce, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIRECT_EMISSION });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * gxCaught, bounce, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIRECT_EMISSION });
      // relit traced Gaussians: their glow is emission, their light sample a light slot, the scatter the path's first kind
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __GX.glow }, bounce, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIRECT_EMISSION });
      // glowing meshes (rindr-emitters): their light sample counts as emission
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( emDirect, bounce + 1u, clampDirect, clampIndirect ), 0.0 );', `${LP.EMISSION}u`, { direct: LP.DIFFUSE });
      wrap('resultColor += vec4f( ${ clampPathContributionFunc }( gxDirect, bounce + 1u, clampDirect, clampIndirect ), 0.0 );', lpLightSlot('gxLightIndex'), { direct: LP.DIFFUSE });
      replaceN(/\n(\t+)let gxScatter = true;/, (m, tab) => `${m}${lpClassify(tab, lpKind(0))}`);
      // the background seen through traced Gaussians (rindr-gaussians)
      replaceN(/\n(\t+)let gxBg = background \* throughputColor;\n/, (m, tab) => `${m}${lpAdd(tab, `${LP.BG}u`, 'gxBg', { direct: LP.DIRECT_BG })}${lpT(tab, 'vec3f( bg.a ) * throughputColor')}\n`);
      // lights hit, emission
      // (three-gpu-pathtracer 0.0.27 collects the hits in lightHits and adds them at the end – camera rays only see
      // lights with visibleToCameraRays, which RINDR does not set, so a later background clear never drops one)
      replaceN(/\n(\t+)lightHits \+= ([^\n]+);/, (m, tab, value) => `\n${tab}{\n\n${tab}\tlet lpV = ${value};\n${tab}\tlightHits += lpV;${lpAdd(`${tab}\t`, `min( li, ${LP.LAST_LIGHT}u )`, 'lpV', { direct: LP.DIRECT_EMISSION })}\n\n${tab}}`);
      replaceN(/\n(\t+)resultColor \+= vec4f\( emission, 0\.0 \);/, (m, tab) => `${m}${lpAdd(tab, `${LP.EMISSION}u`, 'emission', { direct: LP.DIRECT_EMISSION })}`);
      // direct light at a surface: kinds by its own evaluation (the lobes still hold it – the glass shadow ray evaluates
      // no material); at the first surface the light lost to the shadow (light sampling alone, no MIS: an estimate of the
      // occluded direct light by itself)
      replaceN(/\n(\t+)if \( any\( gsShadow > vec3f\( 0\.0 \) \) \) \{(\n\n\t+let lightPdf = lightRec\.pdf \* selectionPdf;)/, (m, tab, rest) => `
${tab}if ( lpOn && ! lpSplit ) {

${tab}\t\${ __LP_ADD }( lpB, ${LP.SHADOW}u, \${ clampPathContributionFunc }( throughputColor * lightRec.emission * evalRec.color * max( vec3f( 1.0 ) - gsShadow, vec3f( 0.0 ) ) / ( lightRec.pdf * selectionPdf ), bounce + 1u, clampDirect, clampIndirect ) );

${tab}}
${tab}if ( any( gsShadow > vec3f( 0.0 ) ) ) {${rest}`);
      replaceN(/(\( directLight, bounce \+ 1u, clampDirect, clampIndirect \);\n)(\t+)(resultColor \+= vec4f\( contribution, 0\.0 \);)/, (m, before, tab, add) => `${before}${tab}${add}${lpAdd(tab, lpLightSlot('lightIndex'), 'contribution', { directW: lpLobes('lightRec.direction') })}`);
      // environment after a bounce, background (camera ray, through glass)
      replaceN(/(\( environment, [^\n]*\n)(\t+)(resultColor \+= vec4f\( contribution, 0\.0 \);)/, (m, before, tab, add) => `${before}${tab}${add}${lpAdd(tab, `${LP.ENV}u`, 'contribution', { direct: LP.DIRECT_BG })}`);
      replaceN(/\n(\t+)resultColor = vec4f\( background, bg\.a \);/, (m, tab) => `${lpClear(tab)}${m}${lpAdd(tab, `${LP.BG}u`, 'background', { direct: LP.DIRECT_BG })}${lpT(tab, 'vec3f( bg.a )')}`);
      replaceN(/\n(\t+)resultColor = vec4f\(\n\t+resultColor\.rgb \+ background,\n[^\n]+\n\t+\);/, (m, tab) => `${m}${lpAdd(tab, `${LP.BG}u`, 'background', { direct: LP.DIRECT_BG })}${lpT(tab, 'select( bg.a, 0.0, transmissiveBackground == \${ TRANSMISSIVE_BACKGROUND_ENVIRONMENT }u ) * envMisWeight * throughputColor')}`, 3);
      // the sample into the sums (before the NaN guard replaces an invalid one)
      replaceN(/\n(\t+)\/\/ RINDR NaN guard /, (m, tab) => `
${tab}// RINDR light passes (light-passes.js): this sample into the sums
${tab}if ( lpOn ) {

${tab}\t\${ __LP_END }( lpB, resultColor.a, f32( sampleCount ), any( ( bitcast<vec4u>( resultColor ) & vec4u( 0x7f800000u ) ) == vec4u( 0x7f800000u ) ) );

${tab}}${m}`);
      const passes = code;
      // kernel features (kernel-features.js): both templates through featureTag – one shader per combination of the
      // scene's features and the passes
      code = module.slice(0, from) + 'const shader = features => __featureTag( features )/* wgsl */`' + module.slice(from + open.length, to) + `\`;
		// RINDR light passes (astro.config.mjs, rindr-light-passes): the kernel variant with the passes
		const shaderPasses = features => __featureTag( features )/* wgsl */\`${passes}\`;
		const bsdfLobesFn = proxyFn( 'material.value.bsdfLobes', params );

		super( shader( __kernelFeatures.current )( params ) );
		this._rindrShaders = { make: ( features, passes ) => ( passes ? shaderPasses : shader )( features )( params ), passes: false, key: '',
			fns: new Map(), nodes: new Map() };
		this._rindrShaders.key = __kernelFeatures.key();
		this._rindrShaders.fns.set( this._rindrShaders.key, this._fn );
		this._rindrShaders.nodes.set( this._rindrShaders.key, this.kernel );` + module.slice(to + close.length);
      const end = code.lastIndexOf('\n}');
      code = code.slice(0, end) + `

	// RINDR kernel variants: the scene's features (kernel-features.js) × light passes on/off. Each shader function is
	// made once; its compute node is kept until a rebuild (scene data, material: setWorkgroupSize) makes the others
	// outdated – switching back to a kept one does not compile again (that restart threw a finished picture away).
	_rindrKey() {

		return __kernelFeatures.key() + ( this._rindrShaders.passes ? '|passes' : '' );

	}

	_rindrFn( key ) {

		const shaders = this._rindrShaders;
		let fn = shaders.fns.get( key );
		if ( ! fn ) {

			fn = shaders.make( new Set( __kernelFeatures.current ), shaders.passes );
			shaders.fns.set( key, fn );

		}
		return fn;

	}

	// the variant for the current features and passes – true if the kernel changed
	_rindrSelect() {

		const shaders = this._rindrShaders;
		const key = this._rindrKey();
		if ( key === shaders.key ) return false;
		shaders.key = key;
		this._fn = this._rindrFn( key );
		const kept = shaders.nodes.get( key );
		if ( kept ) {

			this.kernel = kept;

		} else {

			super.setWorkgroupSize( ...this.workgroupSize );
			shaders.nodes.set( key, this.kernel );

		}
		return true;

	}

	// RINDR light passes: the kernel with the passes or without – true if it changed
	setLightPasses( on ) {

		this._rindrShaders.passes = !! on;
		return this._rindrSelect();

	}

	get lightPasses() {

		return this._rindrShaders.passes;

	}

	// the scene's features changed (material data packed again) – true if the kernel changed
	updateFeatures() {

		return this._rindrSelect();

	}

	get featureKey() {

		return this._rindrShaders.key;

	}

	setWorkgroupSize( x, y, z ) {

		const shaders = this._rindrShaders;
		if ( shaders ) {

			// new scene data: every kept node is outdated – the variant for the features now
			shaders.nodes = new Map();
			shaders.key = this._rindrKey();
			this._fn = this._rindrFn( shaders.key );

		}
		super.setWorkgroupSize( x, y, z );
		if ( shaders ) shaders.nodes.set( shaders.key, this.kernel );
		return this;

	}
` + code.slice(end);
      return { code: head + `import { featureTag as __featureTag } from ${JSON.stringify(KERNEL_FEATURE_TAG_MODULE)};\nimport { kernelFeatures as __kernelFeatures } from ${JSON.stringify(KERNEL_FEATURES_MODULE)};\n` + code, map: null };
    },
  };
}

// Invalid samples (megakernel – fails loudly if the library changed, check on every update): the library rarely produces
// inf/NaN (rough glass, independent of the glass split), such a sample would stay in the pixel's mean until the next
// restart. The sample is dropped instead – the pixel keeps its mean (first sample: black). Checked on the bits: a
// compiler may fold x != x away.
// Adaptive sampling (src/scripts/adaptive-sampling.js, docs/pathtracer.md "Adaptives Sampling" – fails loudly if the
// library changed, check on every update):
// - megakernel: a pixel whose sample count carries the done flag (top bit) returns at once; before a sample is stored
//   its running moments are updated (after rindr-nan-guard: the guarded sample; before rindr-light-passes: both kernel
//   variants get it – off while passes render)
// - render task: after every full sample the adaptive pass (pathtracer.js _adaptiveCycle via adaptiveCycle()) – it
//   may declare the image finished (returns the maximum)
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
        replaceOnce('let sampleCount = textureLoad( ${ params.sampleCountTarget }, indexUV ).r;', `let sampleCount = textureLoad( \${ params.sampleCountTarget }, indexUV ).r;
				// RINDR adaptive sampling (astro.config.mjs): the pixel's noise is below the threshold
				if ( ( sampleCount & 0x80000000u ) != 0u ) {

					return;

				}`);
        replaceOnce('textureStore( ${ params.sampleCountTarget }, indexUV, vec4( nextSampleCount ) );', `\${ __AD_MOMENTS }( indexUV.y * targetDimensions.x + indexUV.x, sampleCount, resultColor.rgb );
				textureStore( \${ params.sampleCountTarget }, indexUV, vec4( nextSampleCount ) );`);
        return { code: `import { AD_MOMENTS_WGSL as __AD_MOMENTS } from ${JSON.stringify(ADAPTIVE_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/MegaKernelPathTracer.js')) {
        replaceOnce('\t\tlet completedSamples = 0;\n', '\t\tlet completedSamples = 0;\n\t\tconst adaptiveTask = {};   // RINDR adaptive sampling: state of this render (a restart makes a new task)\n');
        replaceOnce('\t\t\tcompletedSamples ++;\n', `\t\t\tcompletedSamples ++;
			// RINDR adaptive sampling: may finish the image early (every pixel below the noise threshold)
			completedSamples = __adaptiveCycle( this, completedSamples, adaptiveTask );
			this._completedSamples = completedSamples;
			this._tileProgress = 0;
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

// Cloud volumes (src/scripts/clouds.js, cloud-pt.js – fails loudly if the library changed, check on every update):
// - megakernel: a hit on a volume box (cloud proxy ptVolume 3, splat volume ptVolume 6) runs the shared volume walk
//   (volume-walk.patch.wgsl), right after the material is read; its light samples carry a //@glass-shadow marker
//   (rindr-glass-shadow runs after this plugin)
// - BVHComputeData: meshes with a cloud material are left out like invisible ones – the proxy stands in for them
const CLOUD_PT_MODULE = fileURLToPath(new URL('./src/scripts/materials/cloud-pt.js', import.meta.url));
// one walk for all participating media – cloud volumes (ptVolume 3) and the splat volume (ptVolume 6,
// src/scripts/splat/splat-volume.js, splat-pt.js): src/scripts/volume-pt.js + volume-walk.patch.wgsl
const SPLAT_PT_MODULE = fileURLToPath(new URL('./src/scripts/splat/splat-pt.js', import.meta.url));
const VOLUME_PT_MODULE = fileURLToPath(new URL('./src/scripts/volume-pt.js', import.meta.url));
const VOLUME_WALK_PATCH = fileURLToPath(new URL('./src/scripts/volume-walk.patch.wgsl', import.meta.url));
// Traced Gaussian splats (src/scripts/splat/gaussian-pt.js – docs/splats.md "Gaussian Ray Tracing"; kernel feature
// 'gaussians', fails loudly if the library changed – check on every update):
// - after each ray test: the Gaussians on the stretch up to the hit (or into the distance), front to back – baked colours
//   light the path (emission), the throughput keeps what passes; scans (primary off) not for camera rays
// - the splats' box (ptVolume 6) is invisible to every ray test while they are traced (RINDR's shading model: its
//   getHitOpacity is 0 – pt-shading.js), so camera, path and shadow rays pass it without a hit
// - shadow rays: their transmittance (rindr-glass-shadow, or its stand-in while it is not ported, appends it)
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
      const replaceOnce = (from, to, name) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-cloud: ${from} not found exactly once in ${name} (three-gpu-pathtracer / three-mesh-bvh changed?)`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-mesh-bvh/src/webgpu/BVHComputeData.js')) {
        // ptHidden: helper meshes of the raster only (wool fibre shells, wool.js; fading out grass)
        replaceOnce('let visible = isObjectVisible( object );', () => 'let visible = isObjectVisible( object ) && ! object.material?.userData?.cloud && ! object.userData?.ptHidden && ! object.isSplat;', 'BVHComputeData.js');
        return { code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      replaceOnce(/\n\t+materialInfo\.opacity \*= objectInfo\.color\.a;\n/, m => m + gate('volume', readFileSync(VOLUME_WALK_PATCH, 'utf8')), 'PathTracerMegaKernel.js');
      return { code: `import { CLOUD_PT as __CLOUD } from ${JSON.stringify(CLOUD_PT_MODULE)};\nimport { SPLAT_PT as __SPLAT } from ${JSON.stringify(SPLAT_PT_MODULE)};\nimport { VOLUME_PT as __VOL } from ${JSON.stringify(VOLUME_PT_MODULE)};\n` + code, map: null };
    },
  };
}

// Wool fibres (src/scripts/materials/wool.js, wool-pt.js – fails loudly if the library changed, check on every update):
// - PathtracerBVHComputeData (the path tracer's ray test): a triangle of a wool mesh (ptVolume 4) also tests its shells
//   and keeps fibre hits only (wool-hit.patch.wgsl); the fibre length in local units is set when the ray enters the
//   object
// - BVHComputeData.getBVH: the BVH bounds of wool geometries hold the fibres (wool-bounds.js)
// - megakernel: a fibre hit is shaded at the fibre (position, facing normal), darker towards the roots, tinted
const WOOL_PT_MODULE = fileURLToPath(new URL('./src/scripts/materials/wool-pt.js', import.meta.url));
const WOOL_BOUNDS_MODULE = fileURLToPath(new URL('./src/scripts/materials/wool-bounds.js', import.meta.url));
const WOOL_HIT_PATCH = fileURLToPath(new URL('./src/scripts/materials/wool-hit.patch.wgsl', import.meta.url));
const WOOL_SHADE = `
						// RINDR wool (wool.js, wool-pt.js): a fibre hit lies above the base triangle – shaded there; the surface
						// below (seen between the fibres and where shells part at hard edges) in the colour of the roots
						if ( materialInfo.fogVolume == 4 ) {

							let wlHit = traceOrigin + ray.direction * hitResult.dist;
							let wlShade = \${ __WOOL.shade }( wlHit, vertexData.position.xyz, objectInfo.inverseMatrixWorld, ray.direction, max( materialInfo.iridescenceThicknessMinimum, 1e-9 ) );
							if ( wlShade.x > 0.0 ) {

								vertexData.position = vec4f( wlHit, 1.0 );
								vertexData.normal = vec4f( hitResult.normal, 0.0 );

							}
							materialInfo.color = min( materialInfo.color * wlShade.y, vec3f( 1.0 ) );
							materialInfo.sheenColor = min( materialInfo.color * \${ __WOOL.sheen }, vec3f( 1.0 ) );   // like the raster's shells

						}
`;
function woolPatch() {
  return {
    name: 'rindr-wool',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-wool: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      const head = `import { WOOL_PT as __WOOL } from ${JSON.stringify(WOOL_PT_MODULE)};\n`;
      if (file.endsWith('three-mesh-bvh/src/webgpu/BVHComputeData.js')) {
        replaceOnce(/\n(\t+)return bvh;\n\n\t\}\n\n\t\/\*\*/, (m, tab) => m.replace('return bvh;', 'return __woolBounds( object, bvh );'));   // getBVH (not _getBVHSync, 0.9.17)
        return { code: `import { woolBounds as __woolBounds } from ${JSON.stringify(WOOL_BOUNDS_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        // fibre length of the object the ray is in (local units, 0: no wool)
        replaceOnce("const baseOpacityScalar = float( 1.0 ).toVar( 'bvh_baseOpacity' );", m => `${m}
		const woolLength = float( 0.0 ).toVar( 'bvh_woolLength' );`);
        replaceOnce(/\n(\t+)var triResult = \$\{ intersectRayTriangle \}\( ray, a, b, c, 0\.0 \);/, m => '\n' + gate('wool', readFileSync(WOOL_HIT_PATCH, 'utf8')) + m.slice(1));
        // the ray test is built right after the material data (kernel features collected): without wool no fibre test
        replaceOnce('intersectRangeFn: wgslTagFn/* wgsl */`', () => 'intersectRangeFn: __featureTag()/* wgsl */`');
        replaceOnce(/\n(\t+)let material = \$\{ storage\.materials \}\[ object\.materialIndex \];/, (m, tab) => `${m}\n${tab}\${ woolLength } = select( 0.0, material.iridescenceThicknessMinimum / \${ scratchRayScalar }, material.fogVolume == 4 );`);
        replaceOnce(/\n(\t+)\$\{ scratchRayScalar \} = 1\.0;\n\t+\$\{ baseOpacityScalar \} = 1\.0;/, (m, tab) => `${m}\n${tab}\${ woolLength } = 0.0;`);
        return { code: head + `import { featureTag as __featureTag } from ${JSON.stringify(KERNEL_FEATURE_TAG_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        replaceOnce(/\n\t+vertexData\.position = objectInfo\.matrixWorld \* vertexData\.position;\n/, m => m + gate('wool', WOOL_SHADE));
        return { code: head + code, map: null };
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
							vertexData.normal = vec4f( \${ __EDGES }( vertexData.position.xyz, vertexData.normal.xyz, hit.indices.x, objectInfo._alignment0, materialInfo.anisotropyRotation / max( edScale, 1e-30 ) ), 0.0 );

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
// pieces (curve-mesh.js, userData.ptCurves) carries the object flag rindrCurve (the edges patch's spare transform field
// _rindrPad0, slot 42); its triangles (a, b, a) are straight pieces of hair – the ray test hits a cylinder from a to b
// with the radius in uv.x (mean of both ends), its normal from the axis; the piece a ray leaves and its neighbours on the
// same hair pass (curve-pt.js – the megakernel notes the piece at every hit), other fibres are hit, from inside too.
// The megakernel shades the hit on the cylinder (the triangle gives the axis point). The BVH boxes are grown by the
// radius on the main thread (growCurveBounds). Kernel feature 'curves' (kernel-features.js).
const CURVE_HIT = `
						// RINDR hair (curves/): a piece of hair – cylinder from a to b, radius uv.x; the piece the ray leaves and
						// its neighbours on the same hair are passed (curve-pt.js), every other fibre is hit, from inside too
						if ( \${ curveObject } != 0u ) {

							if ( \${ skipShadowObject } ) {

								continue;

							}
							let cvSkip = \${ __curveSkip };
							if ( cvSkip.x == \${ __curveObjectIndex } + 1u && ( i0 == cvSkip.y || i0 == cvSkip.z || i1 == cvSkip.y || i1 == cvSkip.z ) ) {

								continue;

							}
							let cvR = 0.5 * ( \${ storage.attributes }[ i0 ].uv.x + \${ storage.attributes }[ i1 ].uv.x );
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
									result.indices = vec4u( i0, i1, i2, ti );
									didHit = true;

								}

							}
							continue;

						}
`;
const CURVE_SHADE = `
						// RINDR hair (curves/): the hit lies on the cylinder around the axis point the triangle gives
						if ( objectInfo.rindrCurve != 0u ) {

							vertexData.position = vec4f( traceOrigin + ray.direction * hitResult.dist, 1.0 );
							vertexData.normal = vec4f( hitResult.normal, 0.0 );

						}
`;
// Stage 2 – the hair model (curves/hair-bsdf.js): the surface record gets the model's frame (x along the fibre, z across
// it towards the viewer) and parameters (rindrHair: on, h, β_m from the roughness, β_n from the sheen roughness;
// rindrHairSigma: absorption from the colour – Chiang et al. – and η from the IOR); in kernels with curves every
// bsdfSample / bsdfEvalPdf goes through wrappers that scatter hair hits by the model (light sampling and glowing meshes
// included) – kernels without curves keep the library's calls.
const HAIR_SURFACE = `
						// RINDR hair (curves/hair-bsdf.js): the model's frame and parameters
						if ( objectInfo.rindrCurve != 0u ) {

							let hT = normalize( vertexData.tangent.xyz );
							let hWo = - ray.direction;
							var hZ = hWo - hT * dot( hWo, hT );
							hZ = select( hitResult.normal, normalize( hZ ), dot( hZ, hZ ) > 1e-12 );
							let hY = cross( hZ, hT );
							surface.normalBasis = mat3x3f( hT, hY, hZ );
							surface.normalInvBasis = transpose( surface.normalBasis );
							let hBn = clamp( surface.sheenRoughness, 0.05, 1.0 );
							let hF = 5.969 - 0.215 * hBn + 2.532 * hBn * hBn - 10.73 * hBn * hBn * hBn + 5.574 * hBn * hBn * hBn * hBn + 0.245 * hBn * hBn * hBn * hBn * hBn;
							let hLog = log( max( surface.color, vec3f( 1e-4 ) ) ) / hF;
							surface.rindrHair = vec4f( 1.0, clamp( dot( hitResult.normal, hY ), - 1.0, 1.0 ), clamp( surface.roughness, 0.02, 1.0 ), hBn );
							surface.rindrHairSigma = vec4f( hLog * hLog, max( surface.ior, 1.01 ) );

						}
`;
const HAIR_WRAPPERS = `
		// RINDR hair (rindr-curves): hair hits scatter by the hair model – used in kernels with curves only
		const __rindrHairSampleFn = wgslTagFn/* wgsl */\`
			fn rindrBsdfSample( worldWo: vec3f, surf: \${ __hairSurface } ) -> \${ __hairScatter } {

				if ( surf.rindrHair.x > 0.5 ) {

					var result: \${ __hairScatter };
					let wo = normalize( surf.normalInvBasis * worldWo );
					let hs = \${ __HAIR.sample }( wo, surf.rindrHair.y, surf.rindrHairSigma.xyz, surf.rindrHair.z, surf.rindrHair.w, \${ __HAIR.alpha }, surf.rindrHairSigma.w, \${ rand1 }( \${ __hairRngType } ), \${ rand2 }( \${ __hairRngDirection } ) );
					result.direction = normalize( surf.normalBasis * hs[ 0 ].xyz );
					result.pdf = hs[ 0 ].w;
					result.color = hs[ 1 ].xyz;
					result.isTransmissive = false;
					return result;

				}
				return \${ bsdfSampleFn }( worldWo, surf );

			}
		\`;
		const __rindrHairEvalFn = wgslTagFn/* wgsl */\`
			fn rindrBsdfEvalPdf( worldWo: vec3f, worldWi: vec3f, surf: \${ __hairSurface } ) -> \${ __hairScatter } {

				if ( surf.rindrHair.x > 0.5 ) {

					var result: \${ __hairScatter };
					let wo = normalize( surf.normalInvBasis * worldWo );
					let wi = normalize( surf.normalInvBasis * worldWi );
					let e = \${ __HAIR.eval }( wo, wi, surf.rindrHair.y, surf.rindrHairSigma.xyz, surf.rindrHair.z, surf.rindrHair.w, \${ __HAIR.alpha }, surf.rindrHairSigma.w );
					result.direction = worldWi;
					result.color = e.xyz;
					result.pdf = e.w;
					result.isTransmissive = false;
					return result;

				}
				return \${ bsdfEvalPdfFn }( worldWo, worldWi, surf );

			}
		\`;
`;
const HAIR_MODULE = fileURLToPath(new URL('./src/scripts/curves/hair-bsdf.js', import.meta.url));
const CURVE_PT_MODULE = fileURLToPath(new URL('./src/scripts/curves/curve-pt.js', import.meta.url));
// the piece this hit leaves (curve-pt.js) – for the shadow rays and the next bounce
const CURVE_SKIP_SET = `
						\${ __curveSkip } = select( vec4u( 0u ), vec4u( hitResult.objectIndex + 1u, hitResult.indices.x, hitResult.indices.y, 0u ), objectInfo.rindrCurve != 0u );
`;
function curvesPatch() {
  return {
    name: 'rindr-curves',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const replaceOnce = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-curves: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        // the flag in the edges patch's spare field (runs before this one)
        replaceOnce("_rindrPad0: 'uint',", "rindrCurve: 'uint',");
        replaceOnce(/\n(\t+)transformBufferU32\[ writeOffset \* transformStruct\.getLength\(\) \+ 41 \] = [^\n]+\n/, (m, tab) => `${m}`
          + `${tab}transformBufferU32[ writeOffset * transformStruct.getLength() + 42 ] = object.userData?.ptCurves ? 1 : 0;\n`);
        replaceOnce("const baseOpacityScalar = float( 1.0 ).toVar( 'bvh_baseOpacity' );", m => `${m}
		const curveObject = uint( 0 ).toVar( 'bvh_curveObject' );`);
        replaceOnce(/\n(\t+)let material = \$\{ storage\.materials \}\[ object\.materialIndex \];/, (m, tab) => `${m}\n${tab}\${ curveObject } = object.rindrCurve;\n${tab}\${ __curveObjectIndex } = objectIndex;`);
        replaceOnce(/\n(\t+)\$\{ scratchRayScalar \} = 1\.0;\n\t+\$\{ baseOpacityScalar \} = 1\.0;/, (m, tab) => `${m}\n${tab}\${ curveObject } = 0u;`);
        // (the wool patch put its fibre test right before this line, without a line break after it)
        replaceOnce('var triResult = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );', m => gate('curves', CURVE_HIT) + '\n\t\t\t\t\t\t' + m);
        return { code: `import { CURVE_SKIP as __curveSkip, CURVE_OBJECT_INDEX as __curveObjectIndex } from ${JSON.stringify(CURVE_PT_MODULE)};\n` + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js')) {
        replaceOnce(/\n(\t)specularIntensity: 'f32',\n\}, 'SurfaceRecord' \);/, (m, tab) => m.replace("}, 'SurfaceRecord' );", `${tab}// rindr-curves: hair model (on, h, β_m, β_n) and (absorption, η)\n${tab}rindrHair: 'vec4f',\n${tab}rindrHairSigma: 'vec4f',\n}, 'SurfaceRecord' );`));
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) {
        // both copies of the kernel's template (the light passes made a second one – rindr-light-passes)
        const every = (from, to) => {
          const n = (code.match(new RegExp(from.source, 'g')) || []).length;
          if (n < 1) this.error(`rindr-curves: ${from} not found in ${name}`);
          code = code.replace(new RegExp(from.source, 'g'), to);
        };
        every(/\n\t+vertexData\.position = objectInfo\.matrixWorld \* vertexData\.position;\n/, m => m + gate('curves', CURVE_SHADE));
        every(/\n\t+var surface = \$\{ getSurfaceRecordFn \}\( materialInfo, vertexData, hitResult\.side, hitResult\.normal, view, blurRoughness \);\n/, m => m + gate('curves', CURVE_SKIP_SET + HAIR_SURFACE));
        // a camera ray leaves no piece
        every(/\n\t+var ray: \$\{ rayStruct \};\n/, m => m + gate('curves', '\n\t\t\t\t${ __curveSkip } = vec4u( 0u );\n'));
        replaceOnce(/\n(\t+)const bsdfEvalPdfFn = proxyFn\( 'material\.value\.bsdfEvalPdf', params \);\n/, m => m + HAIR_WRAPPERS);
        // every call in the kernel's template (also those of the other patches – this plugin runs last); the template is
        // a function of the kernel features (rindr-pt-perf)
        const calls = (from, to) => {
          const n = code.split(from).length - 1;
          if (n < 1) this.error(`rindr-curves: ${from} not found in ${name}`);
          code = code.split(from).join(to);
        };
        calls('${ bsdfSampleFn }( view', "${ features.has( 'curves' ) ? __rindrHairSampleFn : bsdfSampleFn }( view");
        calls('${ bsdfEvalPdfFn }( view', "${ features.has( 'curves' ) ? __rindrHairEvalFn : bsdfEvalPdfFn }( view");
        return { code: `import { HAIR_PT as __HAIR } from ${JSON.stringify(HAIR_MODULE)};\n`
          + `import { CURVE_SKIP as __curveSkip } from ${JSON.stringify(CURVE_PT_MODULE)};\n`
          + `import { surfaceRecordStruct as __hairSurface, scatterRecordStruct as __hairScatter } from '../nodes/structs.wgsl.js';\n`
          + `import { RNG_INDEX_SCATTER_TYPE as __hairRngType, RNG_INDEX_SCATTER_DIRECTION as __hairRngDirection } from '../nodes/random.wgsl.js';\n` + code, map: null };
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

// Texture filtering by ray cones (src/scripts/texture-lod.js – details there): the atlas stores mip tiles of every
// texture, the megakernel tracks a cone per path and sets the footprint of each hit (`rindrTexLod`), the material's
// texture reads add their uv scale, sampleTexel picks the level. Runs after the OpenPBR maps are in material.wgsl.js
// and before rindr-light-passes (which copies the finished kernel text into its pass variant). Fails loudly if the
// library changed – check on every update.
const TEXTURE_LOD_MODULE = fileURLToPath(new URL('./src/scripts/texture-lod.js', import.meta.url));
function textureLodPatch() {
  return {
    name: 'rindr-texture-lod',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replace(/\\/g, '/').split('?')[0];
      const name = file.split('/').pop();
      const once = (from, to) => {
        const n = typeof from === 'string' ? code.split(from).length - 1 : (code.match(new RegExp(from.source, 'g')) || []).length;
        if (n !== 1) this.error(`rindr-texture-lod: ${from} not found exactly once in ${name} (three-gpu-pathtracer changed?)`);
        code = code.replace(from, to);
      };
      const head = `import { TEX_LOD as __TEX_LOD, mipLevels as __mipLevels, renderMipTile as __renderMipTile } from ${JSON.stringify(TEXTURE_LOD_MODULE)};\n`;
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/AtlasTexture.js')) {
        // the table's size limit (one uniform buffer)
        once(/\n(\t+)const width = maxDim;\n/, (m, tab) => `\n${tab}this.rindrMaxEntries = 2 ** Math.floor( Math.log2( ( renderer.backend.device.limits.maxUniformBufferBindingSize || 65536 ) / 16 ) );${m}`);
        // mip levels as items of their own
        once(/\n(\t+)\/\/ place taller rects first for tighter skyline occupancy\n/, (m, tab) => `
${tab}// rindr-texture-lod: the mip levels of each texture as tiles of their own (texture-lod.js)
${tab}const rindrMips = textures.map( () => [] );
${tab}if ( this.rindrMips ) {

${tab}\tconst rindrLevels = __mipLevels( items, this.rindrMaxEntries || 4096 );
${tab}\tfor ( let i = 0, l = textures.length; i < l; i ++ ) {

${tab}\t\tconst { w, h } = items[ i ];
${tab}\t\tfor ( let k = 1; k <= rindrLevels[ i ]; k ++ ) items.push( { index: i, level: k, w: Math.max( 1, w >> k ), h: Math.max( 1, h >> k ) } );

${tab}\t}

${tab}}
${m}`);
        once(/\n(\t+)placements\[ item\.index \] = \{ x: placed\.x, y: placed\.y, w: item\.w, h: item\.h, page \};\n/, (m, tab) => `
${tab}const rindrPlace = { x: placed.x, y: placed.y, w: item.w, h: item.h, page };
${tab}if ( item.level ) rindrMips[ item.index ][ item.level - 1 ] = rindrPlace;
${tab}else placements[ item.index ] = rindrPlace;
`);
        once(/\n(\t+)return \{ placements, pageCount: Math\.max\( pages\.length, 1 \) \};/, (m, tab) => `\n${tab}placements.forEach( ( p, i ) => {

${tab}\tp.mips = rindrMips[ i ];

${tab}} );${m}`);
        // table: mip tiles after the textures, w = first mip entry | levels << 24
        once(/\n(\t+)\/\/ RINDR: fixed capacity/, (m, tab) => `
${tab}// rindr-texture-lod: the mip tiles after the textures; w of a texture = index of its first one | levels << 24
${tab}for ( let i = 0, l = placements.length; i < l; i ++ ) {

${tab}\tconst mips = placements[ i ].mips;
${tab}\tif ( ! mips || mips.length === 0 ) continue;
${tab}\tinfo[ i ].w = info.length + mips.length * 16777216;
${tab}\tfor ( const { x, y, w, h, page } of mips ) {

${tab}\t\tinfo.push( new Vector4( ( x & 0xFFFF ) | ( ( y & 0xFFFF ) << 16 ), ( w & 0xFFFF ) | ( ( h & 0xFFFF ) << 16 ), page & 0xFFFF, 0 ) );

${tab}\t}

${tab}}
${m}`);
        // draw them after the textures
        once(/\n(\t+)\/\/ restore the render target's full-size viewport\/scissor and the renderer\n/, (m, tab) => `
${tab}// rindr-texture-lod: the mip tiles, box-filtered from the source
${tab}for ( let i = 0, l = textures.length; i < l; i ++ ) {

${tab}\tconst mips = placements[ i ].mips;
${tab}\tif ( ! mips || mips.length === 0 ) continue;
${tab}\tconst texture = textures[ i ];
${tab}\tconst source = texture.isRenderTargetTexture ? texture : texture.clone();
${tab}\tconst prevAutoUpdate = source.matrixAutoUpdate;
${tab}\t_prevMatrix.copy( source.matrix );
${tab}\tsource.matrixAutoUpdate = false;
${tab}\tsource.matrix.identity();
${tab}\tfor ( const { x, y, w, h, page } of mips ) {

${tab}\t\trenderTarget.viewport.set( x, y, w, h );
${tab}\t\trenderTarget.scissor.set( x, y, w, h );
${tab}\t\trenderer.setRenderTarget( renderTarget, page );
${tab}\t\t__renderMipTile( renderer, source, w, h );

${tab}\t}
${tab}\tif ( texture.isRenderTargetTexture ) {

${tab}\t\tsource.matrixAutoUpdate = prevAutoUpdate;
${tab}\t\tsource.matrix.copy( _prevMatrix );

${tab}\t} else {

${tab}\t\tsource.dispose();

${tab}\t}

${tab}}
${m}`);
        return { code: head + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/PathtracerBVHComputeData.js')) {
        once(/\n(\t+)this\.textureAtlas = new AtlasTexture\(\);\n/, (m, tab) => `${m}${tab}this.textureAtlas.rindrMips = true;   // rindr-texture-lod: mip tiles (not for the IES atlas)\n`);
        return { code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/utils.wgsl.js')) {
        // sampleTexel: with a footprint set, the matching mip tile instead of the texture (level rounded stochastically)
        once(/\n(\t+)let info   = \$\{ textureInfoUniform \}\[ u32\( texIndex \) \];\n/, (m, tab) => `
${tab}\${ [ __TEX_LOD.decl ] }
${tab}var info = \${ textureInfoUniform }[ u32( texIndex ) ];
${tab}// rindr-texture-lod: level = footprint in uv (megakernel) + the map's uv scale (lod) + log2 √texels
${tab}if ( rindrTexLod.z > 0.0 && ( info.w >> 24u ) > 0u ) {

${tab}\tlet tlSize = vec2f( vec2u( info.y & 0xFFFFu, info.y >> 16u ) );
${tab}\tlet tlLevel = rindrTexLod.x + lod + 0.5 * log2( max( tlSize.x * tlSize.y, 1.0 ) );
${tab}\tlet tlK = min( i32( floor( max( tlLevel, 0.0 ) + rindrTexLod.y ) ), i32( info.w >> 24u ) );
${tab}\tif ( tlK > 0 ) {

${tab}\t\tinfo = \${ textureInfoUniform }[ ( info.w & 0xFFFFFFu ) + u32( tlK - 1 ) ];

${tab}\t}

${tab}}
`);
        return { code: head + code, map: null };
      }
      if (file.endsWith('three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js')) {
        // the uv scale of each map's transform (tiling) as `lod` of its read: ½ log2 |det|
        const lod = key => `0.5 * log2( max( abs( determinant( mat2x2f( material.${key}Transform[ 0 ].xy, material.${key}Transform[ 1 ].xy ) ) ), 1e-20 ) )`;
        let n = 0;
        code = code.replace(/(let (\w+) = material\.(\w+)Transform \* vec3f?\( getUvFromChannel\( vertexData, material\.\3 \), 1(?:\.0)? \);\n[^\n]*?sampleTexel\( \2\.xy, material\.\3, )0 \)/g, (m, start, v, key) => { n++; return `${start}${lod(key)} )`; });
        code = code.replace(/(sampleTexel\( \( material\.(\w+)Transform \* vec3f\( getUvFromChannel\( vertexData, material\.\2 \), 1\.0 \) \)\.xy, material\.\2, )0 \)/g, (m, start, key) => { n++; return `${start}${lod(key)} )`; });
        const left = code.match(/sampleTexel\([^;]*, 0 \)/g) || [];
        if (n < 17 || left.length) this.error(`rindr-texture-lod: ${n} texture reads given their uv scale, ${left.length} left without (${left.join(' | ')}) in material.wgsl.js (three-gpu-pathtracer changed?)`);
        return { code, map: null };
      }
      if (!file.endsWith('three-gpu-pathtracer/src/webgpu/compute/PathTracerMegaKernel.js')) return null;
      once(/\n(\t+)const shader = wgslTagFn\/\* wgsl \*\/`/, (m, tab) => `\n${tab}// rindr-texture-lod: vertex attributes of the hit triangle, uv channel lookup\n${tab}const __tlAttributes = contextProxy( 'bvhData.storage.attributes' );\n${tab}const __tlUvFn = contextProxyFn( 'bvhData.fns.getUvFromChannel' );\n${m}`);
      // cone of the path: width at the origin of the current segment (orthographic camera: a pixel), width at the hit
      once(/\n(\t+)var transparentBounce = 0u;/, (m, tab) => `${m}\n${tab}\${ [ __TEX_LOD.decl ] }\n${tab}var tlWidth = \${ __TEX_LOD.orthoHeight } / f32( targetDimensions.y );\n${tab}var tlHitWidth = tlWidth;`);
      once(/\n(\t+)var surface = \$\{ getSurfaceRecordFn \}\( materialInfo, vertexData, hitResult\.side, hitResult\.normal, view, blurRoughness \);\n/, (m, tab) => `
${tab}// rindr-texture-lod: footprint of this hit in the uv of the material's maps (texture-lod.js)
${tab}rindrTexLod = vec3f( 0.0 );
${tab}tlHitWidth = tlWidth + \${ __TEX_LOD.viewHeight } / f32( targetDimensions.y ) * length( vertexData.position.xyz - ray.origin );
${tab}if ( \${ __TEX_LOD.enabled } != 0u && ( materialInfo.map != -1 || materialInfo.normalMap != -1 || materialInfo.roughnessMap != -1 || materialInfo.metalnessMap != -1 || materialInfo.alphaMap != -1 || materialInfo.emissiveMap != -1 ) ) {

${tab}\tlet tlA0 = \${ __tlAttributes }[ hitResult.indices.x ];
${tab}\tlet tlA1 = \${ __tlAttributes }[ hitResult.indices.y ];
${tab}\tlet tlA2 = \${ __tlAttributes }[ hitResult.indices.z ];
${tab}\tlet tlE1 = ( objectInfo.matrixWorld * vec4f( tlA1.position.xyz - tlA0.position.xyz, 0.0 ) ).xyz;
${tab}\tlet tlE2 = ( objectInfo.matrixWorld * vec4f( tlA2.position.xyz - tlA0.position.xyz, 0.0 ) ).xyz;
${tab}\tlet tlWorldArea = length( cross( tlE1, tlE2 ) );
${tab}\tlet tlT0 = \${ __tlUvFn }( tlA0, materialInfo.map );
${tab}\tlet tlD1 = \${ __tlUvFn }( tlA1, materialInfo.map ) - tlT0;
${tab}\tlet tlD2 = \${ __tlUvFn }( tlA2, materialInfo.map ) - tlT0;
${tab}\tlet tlUvArea = abs( tlD1.x * tlD2.y - tlD1.y * tlD2.x );
${tab}\tif ( tlWorldArea > 0.0 && tlUvArea > 0.0 && tlHitWidth > 0.0 ) {

${tab}\t\t// the cone's width (the short axis of a slanted footprint – texture-lod.js) in uv units
${tab}\t\tlet tlFoot = tlHitWidth * sqrt( tlUvArea / tlWorldArea );
${tab}\t\trindrTexLod = vec3f( log2( tlFoot ) + \${ __TEX_LOD.bias }, \${ rand1 }( 196u ), 1.0 );

${tab}\t}

${tab}}
${m}${tab}rindrTexLod = vec3f( 0.0 );   // rindr-texture-lod: shadow rays and alpha tests read full resolution
`);
      // the next segment starts with the width at the hit
      once(/\n(\t+)ray\.origin = \$\{ offsetRayOriginFunc \}\( vertexData\.position\.xyz, scatterRec\.direction, hitResult\.normal \);/, (m, tab) => `\n${tab}tlWidth = tlHitWidth;   // rindr-texture-lod${m}`);
      return { code: head + code, map: null };
    },
  };
}

// .env is not loaded into process.env for the config itself (prefix '' = all keys, read here only)
const fileEnv = loadEnv(process.env.NODE_ENV === 'production' ? 'production' : 'development', process.cwd(), '');

// Megakernel progress (three-gpu-pathtracer 0.0.29+ counts it only in a local variable of its render task): the
// samples every pixel has completed and the share of the current sample's tiles – RINDR reads both (_completedSamples,
// _tileProgress: first sample in one go, regions, injected pictures, motion samples). Fails loudly if the library
// changed – check on every update.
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
      return { code, map: null };
    },
  };
}

// the path tracer's patches in their order (later ones build on earlier ones); only those ported to three-gpu-pathtracer
// 0.0.30 run (src/scripts/pt-ported.js – runtime code checks the same list). Dropped for good because the library does
// it now: cameraRayPatch, atlasCapacityPatch, emittersPatch, the env-CDF and frame-budget parts of pathTracerPerfPatch.
const PT_PATCHES = [
  ['progress', progressPatch], ['shadowCatcher', shadowCatcherPatch], ['pathTracerPerf', pathTracerPerfPatch], ['bucket', bucketPatch], ['ptStandIn', ptStandInPatch],
  ['openPbr', openPbrPatch], ['medium', mediumPatch], ['glassBounces', glassBouncesPatch], ['motionJitter', motionJitterPatch],
  ['cloud', cloudPatch], ['gaussians', gaussianPatch], ['wool', woolPatch], ['soap', soapPatch], ['edges', edgesPatch],
  ['glassShadow', glassShadowPatch], ['caustics', causticsPatch], ['glassSplit', glassSplitPatch], ['nanGuard', nanGuardPatch],
  ['adaptive', adaptivePatch], ['textureLod', textureLodPatch], ['lightPasses', lightPassesPatch], ['curves', curvesPatch],
];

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
    // three-gpu-pathtracer 0.0.30 / three-mesh-bvh 0.10.0 (update in progress – docs/pathtracer.md "Update 0.0.30"): only the
    // patches ported to the new kernels run; the others follow one by one (PT_PATCHES_PENDING, in the old order)
    // (the glass shadows' stand-in in their place until they are ported)
    plugins: [tailwindcss(), threeCompileStatePatch(), ...PT_PATCHES.flatMap(([name, patch]) => (ported(name) ? [patch()]
      : name === 'glassShadow' ? [glassShadowStubPatch()] : []))],
    server: { headers: isolationHeaders },
    preview: { headers: isolationHeaders },
    worker: { format: 'es' },
    // bundle analysis: SOURCEMAP=1 npm run build → bytes per source module from the maps (CLAUDE.md "Bundle")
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
