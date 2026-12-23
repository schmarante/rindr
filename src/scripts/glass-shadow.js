// Shadows of glass in the path tracer (Settings → Path tracing → glass shadows) – uniforms and the shadow test
// (GLASS_SHADOW_TEST) the megakernel calls for its light samples (Vite plugin rindr-glass-shadow in astro.config.mjs:
// next event estimation, shadow catcher, traced Gaussians).
//
//   mode 0 – opaque: the library's behaviour. Shadow rays stop at glass (black shadow); light reaches the shadow only
//            through random caustic paths (diffuse → glass → light), noisy and mostly clamped away.
//   mode 1 – transparent: shadow rays pass transmissive surfaces (up to 16 faces). Per face: Fresnel transmission
//            as seen from outside (the ray is not bent – evaluating an exit face from inside with the straight
//            direction gave total internal reflection for every oblique light, glass under an HDRI stayed black),
//            times cos(bend angle)^6 – light an oblique face would turn away lands elsewhere: structure and dark rims
//            instead of a plain grey filter; tinted like the library's refraction (√ colour per face of a volume,
//            the colour once at a thin wall), absorbed over the distance inside (attenuation colour/distance – the
//            library's medium bookkeeping, see below). No focusing, no noise. Caustic paths (a rough bounce, then a
//            refraction, then a light/the environment/a glowing mesh) are not counted then – the light through glass
//            would come twice; next event estimation through glass takes the full MIS weight (skipped occlusion 1).
//            Lights, the environment (HDRI) and glowing meshes alike, also on the shadow catcher (ground).
//   mode 2 – caustics (caustics.js): as 1, but the light of the lamps / HDRI / glowing meshes through glass and off
//            mirrors comes from the photons (the megakernel drops it from the light samples).
//   colour fringe (mode 1, camera ray hits only): the path's wavelength (its "hero wavelength", importance-sampled
//            over the spectrum like the library's dispersion – its colour weight has a mean of 1 per channel) gets its
//            own IOR (relative spread `fringe`, blue highest); its bend at the first glass face, twice like a prism,
//            tilts a second shadow ray → result = sharp shadow + (what this wavelength sees − sharp) × its colour
//            weight, the colour part (weight − 1) × 3 – edges and rims fan out into spectra (blue outside, red
//            inside), wider the farther behind the glass, fading with exp(−distance / falloff). Smooth glass only
//            (fades out with roughness 0.1 … 0.4 – frosted glass, wax/jelly stand-ins). Plain areas stay noise-free
//            (difference 0). Physically a flat pane would cancel out (in and out parallel) – this is the look, not the
//            physics.
//
// The test (three-gpu-pathtracer 0.0.30): with glass in the scene (kernel feature 'glass') and glass shadows on, or with
// RINDR's volumes (kernel feature 'volume' – the library's test would stop at their boxes), a walk face by face
// (raycastFirstHit – the material's visible side): glass as above (blocks while glass shadows are opaque), at the first
// volume box (clouds, grid volumes, splat volume) the transmittance of all media along the rest of the ray
// (volume-pt.js, jittered march), later box faces stepped over, fog boundaries / objects hidden from shadow rays /
// partially transparent surfaces like the library's test, anything else blocks. Otherwise the library's own shadow ray
// (raycastShadow). (Library test first and the walk
// only for blocked rays: two traversals in every shadow – clear glass on the sample scene 1.16 instead of 1.52
// samples/s.)
// Absorption inside glass: the library's way for media on a shadow ray – the stack's media count from the start up to
// the fog shadow distance, every volume face passed adds (entering) or takes away (leaving) its extinction × (that
// distance − where it lies) – so a vertex inside glass is not absorbed twice (stack + exit face).
// Scattering media (milk glass, accurate subsurface – the library's walk; rindr-glass-shadow adds a light sample per
// scatter event through this test, the medium put on the stack): no bend term, the glass lobe's tint (white for accurate
// subsurface), at the exit face of such a sample × cos θ out / (η² cos θ in).
import { uniform } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagCode, wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';
import { mediumStackStruct, getShadowMediumDepthFn, getShadowTransmittanceFn, getFogShadowDistanceFn } from 'three-gpu-pathtracer/src/webgpu/nodes/medium.wgsl.js';
import { getShadowRayFn } from 'three-gpu-pathtracer/src/webgpu/nodes/lights.wgsl.js';
import { offsetRayOriginFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/utils.wgsl.js';
import { dispersionColorWeightFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js';
import { rindrFeature } from './kernel-feature-tag.js';
import { VOLUME_PT } from './volume-pt.js';

export const GLASS_SHADOW = {
    mode: uniform(1, 'uint'),
    fringe: uniform(0),     // relative IOR spread red ↔ blue of the fringe ray, 0 = no fringe
    falloff: uniform(1),    // distance (world units) over which the fringe fades to 1/e
};

const raycastOutput = contextProxy('bvhData.fns.raycastFirstHit.outputType');
const raycastFirstHit = contextProxyFn('bvhData.fns.raycastFirstHit');
const raycastShadow = contextProxyFn('bvhData.fns.raycastShadow');
const sampleTrianglePoint = contextProxyFn('bvhData.fns.sampleTrianglePoint');
const objects = contextProxy('bvhData.storage.objects');
const materials = contextProxy('shadingModel.storage.materials');
const getMaterialMedium = contextProxyFn('shadingModel.fns.getMaterialMedium');
const getHitOpacity = contextProxyFn('shadingModel.fns.getHitOpacity');
const getHitTransmission = contextProxyFn('shadingModel.fns.getHitTransmission');

// the library's test (no glass in the scene or glass shadows opaque)
const LIBRARY_TEST = wgslTagCode/* wgsl */`
        var shadowHit = ${ raycastOutput }();
        if ( ${ raycastShadow }( shadowRay, &shadowHit ) ) {

            return vec4f( 0.0 );

        }
        return vec4f( ${ getShadowTransmittanceFn }( mediumDepth + shadowHit.fogDepth, shadowHit.occlusion ), shadowHit.skippedOcclusion );
`;

/**
 * The light a light sample lets through on its way: rgb transmittance, a = skipped occlusion (the library's MIS share
 * of surfaces hidden from shadow rays). `glass` is set when the light came through glass (the caller weights it
 * fully – its bsdf-sampled counterpart is a caustic path). origin / normal / direction / light distance as the
 * library's getShadowRay; stack: the media the vertex is in (empty: none); primary: a camera ray's hit (colour
 * fringe); wavelength: the path's (negative until a dispersive hit chose it).
 */
export const GLASS_SHADOW_TEST = wgslTagFn/* wgsl */`
    fn rindrGlassShadow(
        origin: vec3f, normal: vec3f, direction: vec3f, lightDist: f32, stack: ${ mediumStackStruct }, primary: bool,
        wavelength: f32, glass: ptr<function, bool>,
    ) -> vec4f {

        *glass = false;
        var shadowRay: ${ rayStruct };
        ${ getShadowRayFn }( origin, normal, direction, lightDist, &shadowRay );
        let mediumDepth = ${ getShadowMediumDepthFn }( stack, shadowRay.maxDist );
        // one of the two tests in the kernel, never both (each is a ray test of its own, copied to every light sample)
        ${ rindrFeature('glass,volume')/* wgsl */`${ rindrFeature('glassOpaque', true)/* wgsl */`
        // the walk: with glass and glass shadows on, and always with RINDR's volumes (their transmittance – the library's
        // test would stop at their boxes); glass blocks then while glass shadows are opaque
        let gsMode = ${ GLASS_SHADOW.mode };
        {

            var gsResult = vec4f( 0.0 );

            // colour fringe: the path's wavelength; spread = relative IOR difference blue ↔ red
            let gsSpread = select( 0.0, ${ GLASS_SHADOW.fringe }, gsMode == 1u && primary );
            let gsLambda = abs( wavelength );
            let gsBand = clamp( ( 550.0 - gsLambda ) / 300.0, - 0.5, 0.5 );   // visible 400 … 700 nm → +½ … −½ (blue bent most)
            let gsFogDist = ${ getFogShadowDistanceFn }( shadowRay.maxDist );
            var gsT0 = vec3f( 1.0 );
            var gsT1 = vec3f( 1.0 );
            var gsSkipped = 0.0;
            var gsDev = vec3f( 0.0 );   // direction difference of this wavelength behind the glass (pass 0)
            var gsDist = - 1.0;         // distance to the first glass surface (fringe fade)
            var gsOpaque = false;
            var gsPasses = 1u;
            for ( var gsPass = 0u; gsPass < gsPasses; gsPass ++ ) {

                var gsRay = shadowRay;
                if ( gsPass == 1u ) {

                    // this wavelength arrives along a slightly different line: start against its deviation
                    gsRay.direction = normalize( direction - gsDev );

                }
                let gsDir = gsRay.direction;
                var gsT = vec3f( 1.0 );
                var gsDepth = mediumDepth;   // optical depth of the media on the way (library bookkeeping, see above)
                var gsTravel = 0.0;          // distance from the ray's start to the current origin
                var gsBlocked = false;
                var gsGlassHere = false;
                var gsMedia = false;         // the volumes' transmittance along this ray is counted (volume-pt.js)
                for ( var gsI = 0u; gsI < 16u; gsI ++ ) {

                    var gsHit = ${ raycastOutput }();
                    if ( ! ${ raycastFirstHit }( gsRay, &gsHit ) ) {

                        break;

                    }

                    let gsObject = ${ objects }[ gsHit.objectIndex ];
                    let gsMaterial = ${ materials }[ gsObject.materialIndex ];
                    let gsMedium = ${ getMaterialMedium }( gsObject.materialIndex );
                    let gsAt = gsTravel + gsHit.dist;
                    let gsPos = gsRay.origin + gsRay.direction * gsHit.dist;
                    let gsFromOrigin = gsRay.origin;
                    let gsLeft = gsRay.maxDist;
                    gsTravel = gsAt;
                    gsRay.origin = ${ offsetRayOriginFunc }( gsPos, gsDir, gsHit.normal );
                    gsRay.maxDist = max( gsRay.maxDist - gsHit.dist, 1e-4 );

                    // RINDR's volume boxes (clouds and grid volumes 3, splats 6): at the first box on this ray the
                    // transmittance of every medium along the rest of it at once (volume-pt.js) – from the start if it
                    // begins inside one; later box faces are only stepped over (nested boxes counted once). Traced
                    // Gaussians: the box is only stepped over (their transmittance is multiplied in by the caller)
                    if ( gsMaterial.fogVolume == 3 || gsMaterial.fogVolume == 6 ) {

                        ${ rindrFeature('volume')/* wgsl */`
                        if ( ! gsMedia ) {

                            gsMedia = true;
                            // the march's jitter: a hash of the ray (the library's random numbers here – a Sobol dimension
                            // per call inside this loop – made glass + cloud scenes ~20× slower)
                            let gsBits = bitcast<vec3u>( gsFromOrigin ) ^ ( bitcast<vec3u>( gsDir ) * vec3u( 2654435761u, 2246822519u, 3266489917u ) );
                            let gsSeed = ( gsBits.x * 747796405u ) ^ ( gsBits.y * 2891336453u ) ^ gsBits.z;
                            let gsFrom = select( gsHit.dist, 0.0, ${ VOLUME_PT.inside }( gsFromOrigin, true ) );
                            let gsTo = min( ${ VOLUME_PT.exit }( gsFromOrigin, gsDir, true ), gsLeft );
                            if ( gsTo > gsFrom ) {

                                gsT *= ${ VOLUME_PT.transmittance }( gsFromOrigin, gsDir, gsFrom, gsTo, gsSeed ^ ( gsPass * 2654435761u ) );

                            }
                            if ( max( max( gsT.r, gsT.g ), gsT.b ) < 1e-3 ) {

                                gsBlocked = true;
                                break;

                            }

                        }
                        ` }
                        continue;

                    }

                    // fog boundaries (the library's fog volumes): their depth as the library's test counts it
                    if ( gsMedium.fogVolume ) {

                        let gsFog = gsMedium.extinction * ( gsFogDist - gsAt );
                        gsDepth += select( - gsFog, gsFog, gsHit.side > 0.0 );
                        continue;

                    }

                    // objects hidden from shadow rays: passed, their share of the MIS weight as the library records it
                    if ( gsObject.visibleToShadowRays == 0u ) {

                        let gsSide = ${ getHitOpacity }( gsObject.materialIndex, gsObject.color.a, gsHit.indices.xyz, gsObject.attributesOffset, gsHit.barycoord, gsHit.side );
                        let gsTrans = ${ getHitTransmission }( gsObject.materialIndex, gsHit.indices.xyz, gsObject.attributesOffset, gsHit.barycoord );
                        gsSkipped += ( 1.0 - gsSkipped ) * gsSide * ( 1.0 - gsTrans );
                        continue;

                    }

                    if ( gsMaterial.transmission <= 0.0 || gsMaterial.matte != 0 || gsMode == 0u || gsI == 15u ) {

                        // partially transparent surfaces: their opacity's share blocked (the library's test)
                        let gsOpacity = ${ getHitOpacity }( gsObject.materialIndex, gsObject.color.a, gsHit.indices.xyz, gsObject.attributesOffset, gsHit.barycoord, 0.0 );
                        if ( gsOpacity < 1.0 && gsI < 15u ) {

                            gsT *= 1.0 - gsOpacity;
                            continue;

                        }
                        gsBlocked = true;
                        break;

                    }

                    let gsFirst = ! gsGlassHere;
                    gsGlassHere = true;
                    if ( gsPass == 0u && gsDist < 0.0 ) {

                        gsDist = gsAt;

                    }

                    // smooth normal, facing against the ray
                    let gsVertex = ${ sampleTrianglePoint }( gsHit.barycoord, gsHit.indices.xyz, gsObject.attributesOffset );
                    var gsN = normalize( ( transpose( gsObject.inverseMatrixWorld ) * vec4f( gsVertex.normal.xyz, 0.0 ) ).xyz );
                    gsN = select( gsN, - gsN, dot( gsN, gsDir ) > 0.0 );

                    // Fresnel transmission as seen from outside the glass – the ray is not bent: refracted, the exit angle
                    // inside matches the entry angle outside (slab, sphere) and the transmission is the same both ways
                    let gsThin = gsMaterial.thinWall != 0;
                    let gsIor = max( gsMaterial.ior, 1.0 );
                    let gsEta = 1.0 / gsIor;
                    let gsCos = clamp( dot( - gsDir, gsN ), 0.0, 1.0 );
                    let gsCosT = sqrt( max( 1.0 - gsEta * gsEta * ( 1.0 - gsCos * gsCos ), 0.0 ) );
                    let gsRs = ( gsEta * gsCos - gsCosT ) / ( gsEta * gsCos + gsCosT );
                    let gsRp = ( gsCos - gsEta * gsCosT ) / ( gsCos + gsEta * gsCosT );
                    let gsFresnel = clamp( 0.5 * ( gsRs * gsRs + gsRp * gsRp ), 0.0, 1.0 );
                    var gsPassed = gsMaterial.transmission * ( 1.0 - gsFresnel );
                    // the glass lobe's tint (RINDR's shading model: white for accurate subsurface – the medium brings the colour)
                    let gsTint = mix( gsMaterial.color * gsObject.color.rgb, vec3f( 1.0 ), gsMaterial.mediumTint );
                    if ( gsThin ) {

                        // both faces of a thin wall at once, its colour once
                        gsPassed *= 1.0 - gsFresnel;
                        gsT *= gsPassed * gsTint;

                    } else {

                        // light bent away: the more an oblique face would turn the ray, the less of the light on this line
                        // arrives here (it lands elsewhere) – structure and dark rims in the shadow instead of a plain grey
                        // filter; cos of the bend angle ^ 6 – not in a scattering medium (milk glass, accurate subsurface: the
                        // light spreads inside anyway; what it scatters away counts in the extinction). Colour: √ per face,
                        // like the library's refraction
                        if ( gsMedium.scatterStrength <= 0.0 ) {

                            let gsTurn = clamp( dot( refract( gsDir, gsN, gsEta ), gsDir ), 0.0, 1.0 );
                            let gsTurn2 = gsTurn * gsTurn;
                            gsPassed *= gsTurn2 * gsTurn2 * gsTurn2;

                        } else if ( gsFirst && gsHit.side < 0.0 ) {

                            // a light sample from inside the medium (a scatter event of the walk): outside light arrives
                            // refracted, within the critical cone – per solid angle outside along the straight line
                            // × cos θ out / ( η² cos θ in ); the library's refraction leaves out the radiance factor η²
                            // (it cancels between entry and exit), so the medium's radiance is in outside units
                            gsPassed *= gsEta * gsEta * gsCos / sqrt( max( 1.0 - ( 1.0 - gsCos * gsCos ) * gsEta * gsEta, 1e-8 ) );

                        }
                        gsT *= gsPassed * sqrt( gsTint );

                    }

                    // absorption inside: entering adds the volume's depth from here to the fog shadow distance, leaving takes
                    // it away again (the stack holds the volumes the ray starts in)
                    if ( gsMedium.volume ) {

                        let gsAbs = gsMedium.extinction * ( gsFogDist - gsAt );
                        gsDepth += select( - gsAbs, gsAbs, gsHit.side > 0.0 );

                    }

                    // dispersion: how much farther this wavelength is bent than the mean one at the first face, twice (like a
                    // prism: in and out). Physically a flat pane cancels out (in and out parallel) – then most glass would
                    // show no fringe at all; this is the look, not the physics. Rough transmission (frosted glass, the
                    // wax/jelly stand-ins) scatters – no prism there
                    let gsSpreadHere = gsSpread * ( 1.0 - smoothstep( 0.1, 0.4, gsMaterial.roughness ) );
                    if ( gsPass == 0u && gsSpreadHere > 0.0 && gsDist == gsAt ) {

                        let gsEtaBand = 1.0 / max( gsIor * ( 1.0 + gsSpreadHere * gsBand ), 1.0 );
                        gsDev = 2.0 * ( refract( gsDir, gsN, gsEtaBand ) - refract( gsDir, gsN, gsEta ) );

                    }

                    if ( max( max( gsT.r, gsT.g ), gsT.b ) < 1e-3 ) {

                        gsBlocked = true;
                        break;

                    }

                }

                if ( gsBlocked ) {

                    gsT = vec3f( 0.0 );

                } else {

                    gsT *= ${ getShadowTransmittanceFn }( gsDepth, 0.0 );

                }

                if ( gsPass == 0u ) {

                    gsT0 = gsT;
                    gsOpaque = gsBlocked;
                    *glass = gsGlassHere && ! gsBlocked;
                    if ( *glass && dot( gsDev, gsDev ) > 1e-10 ) {

                        gsPasses = 2u;

                    }

                } else {

                    gsT1 = gsT;

                }

            }

            if ( gsOpaque ) {

                gsResult = vec4f( 0.0 );

            } else if ( gsPasses == 2u ) {

                // spectral: the sharp shadow plus the difference this wavelength sees (zero where nothing changes → no
                // colour noise on plain glass shadows), fading with the distance behind the glass. Its colour weight has
                // a mean of 1 – only the colour part (weight − 1, mean 0) is amplified (× 3, the spread bands are narrow),
                // the brightness stays the plain average. A wavelength already chosen by a dispersive surface carries its
                // colour in the throughput.
                let gsColor = select( ${ dispersionColorWeightFunc }( gsLambda ), vec3f( 1.0 ), wavelength > 0.0 );
                let gsFade = exp( - gsDist / max( ${ GLASS_SHADOW.falloff }, 1e-6 ) );
                gsResult = vec4f( max( gsT0 + ( gsT1 - gsT0 ) * ( 1.0 + 3.0 * ( gsColor - 1.0 ) ) * gsFade, vec3f( 0.0 ) ), gsSkipped );

            } else {

                gsResult = vec4f( gsT0, gsSkipped );

            }
            return gsResult;

        }
        ` }` }
        ${ rindrFeature('glass,volume', true)/* wgsl */`${ LIBRARY_TEST }` }
        ${ rindrFeature('glassOpaque')/* wgsl */`${ LIBRARY_TEST }` }

    }
`;
