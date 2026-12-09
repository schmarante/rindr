						// RINDR shadow catcher – inserted by the Vite plugin in astro.config.mjs (see shadow-catcher.js).
						// Replaces the library's matte branch (after the surface record: vertexData is in world space). A matte surface (the ground) hit by the camera ray
						// shows the background multiplied by the share of light that reaches it: one light
						// direction per sample (environment ∝ luminance · cos via rejection, or one of the lights,
						// chosen by its share of the unshadowed irradiance), one shadow ray, result 0 or 1 – the
						// mean over the samples is exactly (irradiance with occluders) / (irradiance without).
						// Seen in reflections (bounce > 0) it shows the dome floor (environment colour via
						// domeDirection) with the shadow – like a geometry dome – or (floor.w) the backdrop colour. Without MIS: next
						// event estimation never reaches it (its shadow rays are blocked by the catcher), so the
						// light from below comes only through these hits.
						if ( materialInfo.matte != 0 ) {

							let scPos = vertexData.position.xyz;

							if ( ${ __SC.params }.w > 0.5 ) {

								let scParams = ${ __SC.params };
								let scLights = ${ __SC.lights };
								let scLights2 = ${ __SC.lights2 };
								let scUp = vec3f( 0.0, 1.0, 0.0 );
								let scRand = ${ rand4 }( ${ RNG_INDEX_DIRECT_LIGHT_SAMPLE } ).xyz;
								var scDir = vec3f( 0.0, 1.0, 0.0 );
								var scDist = ${ LIGHT_FAR_DISTANCE };
								var scWeight = 0.0;
								var scDirectional = false;   // a lamp (they all send caustic photons)
								if ( scRand.x < scParams.x ) {

									// environment: direction ∝ luminance (importance sampling of the HDRI), accepted with
									// probability cos → distributed ∝ L · cos, every sample is simply visible (1) or not
									// (0) – an unshadowed ground is exactly 1, no noise. No accepted direction after
									// 16 tries (almost no light from above) → counts as lit.
									scWeight = 1.0;
									for ( var scTry = 0u; scTry < 16u; scTry ++ ) {

										let scR = ${ rand4 }( 100u + scTry ).xyz;
										let scEnv = ${ __scSampleEnvDir }( scR.yz );
										if ( scEnv.pdf > 0.0 && scR.x < dot( scEnv.direction, scUp ) ) {

											scDir = scEnv.direction;
											scWeight = 2.0;   // marker: direction found → shadow ray
											break;

										}

									}
									scWeight = select( 0.0, 1.0, scWeight > 1.5 );
									if ( scWeight == 0.0 ) {

										scWeight = - 1.0;   // nothing found: lit without a shadow ray

									}

								} else {

									// a light, chosen by its share (scLights, scLights2 = probabilities in path tracer order, up to 8)
									var scAcc = scParams.x;
									var scIndex = 0u;
									for ( var scI = 0u; scI < 8u; scI ++ ) {

										scIndex = scI;
										scAcc += select( scLights2[ scI & 3u ], scLights[ scI & 3u ], scI < 4u );
										if ( scRand.x < scAcc ) {

											break;

										}

									}

									scIndex = min( scIndex, max( ${ __scLightsCount }, 1u ) - 1u );   // rounding past the last share
									let scLight = ${ __scRandomLightSample }( scIndex, scPos, scRand.yz );
									scDir = scLight.direction;
									scDirectional = scLight.lightType != 5;
									scDist = scLight.dist;   // the shadow ray stops short of the light (getShadowRay)
									scWeight = select( 0.0, 1.0, scLight.pdf > 0.0 );

								}

								var scLit = vec3f( select( 0.0, 1.0, scWeight < 0.0 ) );
								if ( scWeight > 0.0 ) {

									// shadow ray – through glass when glass shadows are transparent (glass-shadow.js); the marker's
									// distance is the light's (the shadow ray stops short of it, as the library's getShadowRay)
									//@glass-shadow scPos | scDir | scDist | scUp | bounce == 0u
									scLit = gsShadow * scWeight;
									${ __rindrFeature( 'caustics' )/* wgsl */`
									// caustics (caustics.js): the light of the lamps / the HDRI through glass comes from the photons here
									if ( gsGlass && ${ __CA_COV }( scDirectional, scRand.x < scParams.x ) ) {

										scLit = vec3f( 0.0 );

									}
									` }

								}

								// strength 0…1
								var scShadow = mix( vec3f( 1.0 ), scLit, scParams.z );
								${ __rindrFeature( 'caustics' )/* wgsl */`
								// caustics (caustics.js): their irradiance relative to the unshadowed one (π / E_total in bounce.y)
								scShadow += ${ __CA_IRR }( scPos, scUp, ${ rand2 }( 234u ) ) * ( ${ __SC.bounce }.y / 3.14159265 ) * scParams.z;
								` }
								let scLookup = ${ __DOME }( ray.origin, ray.direction, ${ rand1 }( 130u ) );
								// ground reflection / bad weather (ground-reflection.js): reflection share r, roughness,
								// darkening d – background × shadow × (1 − r) × d, the rest continues as reflection ray
								let scSurf = ${ __GROUND }( scPos, - ray.direction );
								var scBase = vec3f( 0.0 );   // what is seen of the ground without reflection
								if ( bounce == 0u ) {

									// × throughput: what lies in front of the ground on the camera ray (traced Gaussians, volumes)
									// lets this much through – added to their light (assigned, it overwrote it: a smoke splat
									// reaching below the ground edge was cut off there in HQ, user)
									let scBg = ${ sampleBackground }( scLookup, ${ rand2 }( ${ RNG_INDEX_BACKGROUND_SAMPLE } ) );
									scBase = scBg.rgb * scShadow * scSurf.z * throughputColor;
									resultColor = vec4f( resultColor.rgb + scBase * ( 1.0 - scSurf.x ), 1.0 );

								} else {

									// seen in a reflection: the HDRI below the horizon (dome floor), or – floor.w – the floor in
									// the colour the camera sees it (the backdrop) with its shadow, like the matte floor of a MAX file
									let scFloor = select( ${ sampleEnvColor }( scLookup ).rgb, ${ __SC.floor }.rgb, ${ __SC.floor }.w > 0.5 );
									scBase = ${ clampPathContributionFunc }( scFloor * scShadow * scSurf.z * throughputColor, bounce );
									resultColor += vec4f( scBase * ( 1.0 - scSurf.x ), 0.0 );

								}
								// what continues from the ground: the reflection ray and/or a bounce ray for the light the model
								// throws onto the ground – with both, one of them per sample (each × 2)
								let scBounceOn = ${ __SC.bounce }.x > 0.0 && ${ __SC.bounce }.y > 0.0;
								let scMirrorOn = scSurf.x > 1e-3;
								let scBoth = scBounceOn && scMirrorOn;
								let scPick = select( 0.0, ${ rand1 }( 151u ), scBoth );
								let scScale = select( 1.0, 2.0, scBoth );
								if ( scMirrorOn && ( ! scBoth || scPick < 0.5 ) ) {

									// only the model is mirrored (HDRI background hidden): count the ground as if the
									// reflection ray misses; if it hits something, that is taken back (top of the loop)
									if ( scSurf.w < 0.5 ) {

										scMirrorBg = scBase * scSurf.x * scScale;
										resultColor += vec4f( scMirrorBg, 0.0 );
										scMirrorPending = true;

									}

									// glossy around the mirror direction (spread ∝ roughness²), never into the ground
									var scRefl = reflect( ray.direction, scUp );
									let scRough = scSurf.y * scSurf.y;
									if ( scRough > 0.0 ) {

										let scU = ${ rand2 }( 120u );
										let scZ = 1.0 - 2.0 * scU.x;
										let scRr = sqrt( max( 0.0, 1.0 - scZ * scZ ) );
										let scPhi = 6.283185307 * scU.y;
										scRefl = normalize( scRefl + vec3f( scRr * cos( scPhi ), scRr * sin( scPhi ), scZ ) * scRough * 1.5 );

									}
									if ( scRefl.y < 1e-3 ) {

										scRefl = normalize( vec3f( scRefl.x, abs( scRefl.y ) + 1e-3, scRefl.z ) );

									}
									throughputColor *= scSurf.x * scScale;
									ray.origin = ${ offsetRayOriginFunc }( scPos, scRefl, scUp );
									traceOrigin = ray.origin;   // the traversal starts there (alpha passes move only it)
									rayStart = 0.0;
									ray.direction = scRefl;
									maxDist = 0.0;
									scatterPdf = 1e6;   // like a mirror: no next event estimation here, environment hits count fully
									isFullyTransmissive = false;
									${ rngNextBounce }();
									continue;

								}
								if ( scBounceOn ) {

									// colour bleeding: a cosine-distributed ray upwards; only if it hits the model does the
									// path continue there (material, lights, further bounces – also back onto the ground, every
									// time a path meets it, like real geometry). Albedo = HDRI floor colour here (also with the
									// HDRI background hidden) × π / E (E = unshadowed irradiance, luminance): the ground acts as
									// a matte surface in the colour of the HDRI floor, ≤ 0.9 (no gain over the bounces); the
									// strength slider only scales the bounce seen by the camera. Sky and lights seen from the
									// ground are already in the shadow ratio (that ray simply ends).
									let scC = ${ rand2 }( 152u );
									let scS = sqrt( scC.x );
									let scPhiB = 6.283185307 * scC.y;
									let scDirB = vec3f( scS * cos( scPhiB ), sqrt( max( 1.0 - scC.x, 0.0 ) ), scS * sin( scPhiB ) );
									var scRayB: ${ rayStruct };
									scRayB.origin = ${ offsetRayOriginFunc }( scPos, scDirB, scUp );
									scRayB.direction = scDirB;
									scRayB.maxDist = 0.0;
									var scHitB: ${ raycastOutput };
									if ( ${ raycastFirstHitFn }( scRayB, &scHitB ) && ${ materialsStorage }[ ${ objectsStorage }[ scHitB.objectIndex ].materialIndex ].matte == 0
										&& ${ materialsStorage }[ ${ objectsStorage }[ scHitB.objectIndex ].materialIndex ].fogVolume != 3
										&& ${ materialsStorage }[ ${ objectsStorage }[ scHitB.objectIndex ].materialIndex ].fogVolume != 6 ) {

										let scAlbedo = min( ${ sampleEnvColor }( scLookup ).rgb * ${ __SC.bounce }.y, vec3f( 0.9 ) );
										let scGain = select( 1.0, ${ __SC.bounce }.x, bounce == 0u );
										throughputColor *= scAlbedo * ( scGain * scSurf.z * ( 1.0 - scSurf.x ) * scScale );
										// a rough bounce: glass after it is a caustic path (glass-shadow.js, rindr-glass-shadow)
										gsRough = true;
										gsCaustic = false;
										ray.origin = scRayB.origin;
										traceOrigin = ray.origin;   // the traversal starts there (alpha passes move only it)
										rayStart = 0.0;
										ray.direction = scDirB;
										maxDist = 0.0;
										scatterPdf = max( scDirB.y, 1e-4 ) / 3.14159265;
										isFullyTransmissive = false;
										${ rngNextBounce }();
										continue;

									}

								}
								break;

							}

							// catcher inactive: invisible – passed like the library's alpha pass through (the ray keeps its
							// origin, the traversal starts behind the ground; no bounce used)
							if ( alphaDepth >= maxTransparentBounces ) {

								break;

							}
							traceOrigin = ${ offsetRayOriginFunc }( scPos, ray.direction, hit.normal );
							maxDist = max( maxDist - hit.dist, 0.0 );
							rayStart += hit.dist;
							alphaDepth ++;
							${ rngNextBounce }();
							bounce --;
							continue;

						}
