// RINDR volumes (volume-pt.js) – inserted into three-gpu-pathtracer's megakernel by the Vite plugin rindr-cloud
// (astro.config.mjs) right after the material of a hit is read. One walk for every participating medium (cloud volumes,
// splat volume, grid volumes): a hit on any volume box starts it, it tracks all media until every box is left or a
// surface is reached. Own random generator (PCG, seeded once per bounce): hundreds of draws per path.
// (three-gpu-pathtracer 0.0.29+: the light sample at a scatter event is the library's sampleLight – light, environment
// or glowing triangles, selection pdf included – with the shadow test of rindr-glass-shadow (//@glass-shadow marker:
// glass, the volumes' transmittance) and the library's getDirectLight for the MIS weight; the vertex's pre-chosen
// light sample is dropped – the walk continues or ends the path before it is used.)
						if ( materialInfo.fogVolume == 3 || materialInfo.fogVolume == 6 ) {

							let vmScale = length( objectInfo.matrixWorld[ 0 ].xyz ) + length( objectInfo.matrixWorld[ 1 ].xyz ) + length( objectInfo.matrixWorld[ 2 ].xyz );
							let vmEps = 1e-5 * vmScale;
							// scans are drawn by the raster over the path traced image: camera rays pass the splat medium
							let vmSplatOn = ! ( bounce == 0u && ${ __VOL.splatPrimary } < 0.5 );
							var vmRng = u32( ${ rand1 }( 190u ) * 4294967040.0 ) ^ ( bounce * 2654435761u );
							let vmHitPos = traceOrigin + ray.direction * hitResult.dist;   // from the traversal start
							// already inside a medium (camera in a cloud, a bounce off a surface inside one): from the traversal start
							var vmPos = select( vmHitPos, traceOrigin, hitResult.side < 0.0 || ${ __VOL.inside }( traceOrigin, vmSplatOn ) );
							var vmDir = ray.direction;
							var vmScattered = false;
							var vmDone = false;
							var vmAlive = true;
							// russian roulette from the 3rd event (unbiased): dense dark media (a smoke splat's core) scattered dozens of times
							// per path, each with a light sample – HQ took 6× as long; white clouds keep their paths (keep ≈ albedo)
							for ( var vmEvent = 0u; vmEvent < 64u; vmEvent ++ ) {

								// segment: until every medium's box is left, or the first real surface before (faces of volume boxes are
								// stepped over – the media are tracked here)
								var vmEnd = ${ __VOL.exit }( vmPos, vmDir, vmSplatOn );
								var vmSurface = false;
								var vmSkipped = 0.0;
								var vmRay: ${ rayStruct };
								vmRay.direction = vmDir;
								for ( var vmTry = 0u; vmTry < 8u; vmTry ++ ) {

									if ( vmEnd - vmSkipped <= vmEps ) {

										break;

									}
									vmRay.origin = vmPos + vmDir * ( vmSkipped + vmEps );
									vmRay.maxDist = vmEnd - vmSkipped;
									var vmHit = ${ raycastOutput }();
									if ( ! ${ raycastFirstHitFn }( vmRay, &vmHit ) ) {

										break;

									}
									let vmAt = vmSkipped + vmEps + vmHit.dist;
									if ( vmAt >= vmEnd ) {

										break;

									}
									let vmFog = ${ materialsStorage }[ ${ objectsStorage }[ vmHit.objectIndex ].materialIndex ].fogVolume;
									if ( vmFog == 3 || vmFog == 6 ) {

										vmSkipped = vmAt;
										continue;

									}
									vmEnd = vmAt;
									vmSurface = true;
									break;

								}

								// delta tracking against the summed majorants; empty stretches jumped over
								var vmT = 0.0;
								var vmKind = 0.0;
								var vmSlot = 0.0;
								for ( var vmK = 0u; vmK < 2048u; vmK ++ ) {

									if ( vmT >= vmEnd ) {

										break;

									}
									let vmM = ${ __VOL.majorant }( vmPos + vmDir * vmT, vmDir, vmSplatOn );
									let vmLim = min( vmM.y, vmEnd - vmT );
									if ( vmM.x <= 0.0 ) {

										vmT += vmLim + vmEps;
										continue;

									}
									vmRng = vmRng * 747796405u + 2891336453u;
									let vmStep = - log( 1.0 - ${ __CLOUD.pcg }( vmRng ) ) / vmM.x;
									if ( vmStep >= vmLim ) {

										vmT += vmLim + vmEps;
										continue;

									}
									vmT += vmStep;
									vmRng = vmRng * 747796405u + 2891336453u;
									let vmPick = ${ __VOL.pick }( vmPos + vmDir * vmT, vmSplatOn, ${ __CLOUD.pcg }( vmRng ) * vmM.x );
									if ( vmPick.x > 0.5 ) {

										vmKind = vmPick.x;
										vmSlot = vmPick.y;
										break;

									}

								}

								if ( vmKind < 0.5 ) {

									// out of all media (or onto the surface inside): the path goes on from there – at least past the face hit
									var vmNext = vmPos + vmDir * select( vmEnd + vmEps, max( vmEnd - vmEps, 0.0 ), vmSurface );
									if ( ! vmSurface && dot( vmNext - traceOrigin, ray.direction ) < hitResult.dist + vmEps ) {

										vmNext = vmHitPos + ray.direction * vmEps;

									}
									vmPos = vmNext;
									vmDone = true;
									break;

								}

								// scattering event – cloud (its albedo, two Henyey-Greenstein lobes) or splats (baked: their colour reaches
								// the eye, the path ends; relit: albedo = colour or override material, isotropic); phase ( g1, g2, share of g2 )
								vmPos = vmPos + vmDir * vmT;
								var vmPh = ${ __VOL.cloudPhase };
								if ( vmKind > 2.5 ) {

									// grid volume (smoke, cloud, fire): emission of the collision (σa / σt × Le – collision estimator), then
									// its albedo and anisotropy
									let vmGs = u32( vmSlot );
									resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __VOL.gridEmit }( vmGs, vmPos ), bounce ), 0.0 );
									throughputColor *= ${ __VOL.gridAlbedo }( vmGs );
									vmPh = vec3f( ${ __VOL.gridG }( vmGs ), 0.0, 0.0 );

								} else if ( vmKind > 1.5 ) {

									let vmSc = ${ __SPLAT.color }( ( ${ __SPLAT.inverse } * vec4f( vmPos, 1.0 ) ).xyz );
									if ( ${ __SPLAT.relit } < 0.5 ) {

										resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * vmSc, bounce ), 0.0 );
										vmAlive = false;
										break;

									}
									var vmSa = vmSc;
									if ( ${ __SPLAT.override } > 0.5 ) {

										vmSa = ${ __SPLAT.tint } * pow( clamp( dot( vmSc, vec3f( 0.2126, 0.7152, 0.0722 ) ) / max( ${ __SPLAT.mean }, 1e-4 ), 0.0, 4.0 ), ${ __SPLAT.detail } );

									}
									resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * ${ __SPLAT.glow }, bounce ), 0.0 );
									throughputColor *= min( vmSa, vec3f( 0.98 ) );
									vmPh = vec3f( 0.0 );

								} else {

									throughputColor *= ${ __VOL.cloudAlbedo }( u32( vmSlot ) );

								}
								vmScattered = true;
								gsRough = true;
								gsCaustic = false;

								// next event estimation: one light, the environment or the glowing triangles by their estimated
								// contribution (the library's sampleLight, pdf × selection); the light let through by every medium and
								// glass on the way (the shadow test of rindr-glass-shadow); MIS with the phase function (getDirectLight)
								if ( misEnabled != 0u ) {

									vmRng = vmRng * 747796405u + 2891336453u;
									let vmU0 = ${ __CLOUD.pcg }( vmRng );
									vmRng = vmRng * 747796405u + 2891336453u;
									let vmU1 = ${ __CLOUD.pcg }( vmRng );
									vmRng = vmRng * 747796405u + 2891336453u;
									let vmU2 = ${ __CLOUD.pcg }( vmRng );
									vmRng = vmRng * 747796405u + 2891336453u;
									let vmU3 = ${ __CLOUD.pcg }( vmRng );
									let vmLight = ${ sampleLightFn }( vmPos, vec4f( vmU0, vmU1, vmU2, vmU3 ) );
									let vmPhase = ${ __CLOUD.phasePdf }( dot( vmDir, vmLight.direction ), vmPh );
									if ( vmLight.pdf > 0.0 && vmPhase > 0.0 ) {

										//@glass-shadow vmPos | vmLight.direction | vmLight.dist | vmLight.direction | false
										if ( any( gsShadow > vec3f( 0.0 ) ) ) {

											// through glass the full weight (its phase-sampled counterpart is a caustic path)
											resultColor += vec4f( ${ getDirectLightFn }(
												vmLight.pdf, vmLight.emission, vmLight.lightType, vec3f( vmPhase ), vmPhase,
												gsShadow, select( gsLight.a, 1.0, gsGlass ), throughputColor, bounce + 1u, maxBounces + glassBounce,
											), 0.0 );

										}

									}

								}

								// new direction
								vmRng = vmRng * 747796405u + 2891336453u;
								let vmH0 = ${ __CLOUD.pcg }( vmRng );
								vmRng = vmRng * 747796405u + 2891336453u;
								let vmH1 = ${ __CLOUD.pcg }( vmRng );
								let vmNewDir = ${ __CLOUD.phaseSample }( vmDir, vmPh, vec2f( vmH0, vmH1 ) );
								scatterPdf = ${ __CLOUD.phasePdf }( dot( vmDir, vmNewDir ), vmPh );
								minPdf = min( minPdf, scatterPdf );
								vmDir = vmNewDir;

								// russian roulette after a few events (the albedo only ever lowers the throughput; cap PT_MOTION.mediumKeep – pt-motion.js)
								if ( vmEvent >= 2u ) {

									let vmKeep = clamp( max( max( throughputColor.r, throughputColor.g ), throughputColor.b ), 0.05, ${ __PT_MOTION.mediumKeep } );
									vmRng = vmRng * 747796405u + 2891336453u;
									if ( ${ __CLOUD.pcg }( vmRng ) > vmKeep ) {

										vmAlive = false;
										break;

									}
									throughputColor /= vmKeep;

								}

							}

							if ( ! vmDone || ! vmAlive ) {

								break;

							}

							if ( vmScattered ) {

								// a new vertex: the next segment starts at the last scatter, MIS against its phase function
								isFullyTransmissive = false;
								mediumScattered = false;
								ray.origin = vmPos;
								ray.direction = vmDir;
								traceOrigin = ray.origin;
								rayStart = 0.0;
								maxDist = 0.0;

							} else {

								// no scattering: like the library's alpha pass – the ray keeps its origin (MIS of lights hit later), the
								// traversal starts past the media, the bounce does not count
								if ( alphaDepth >= maxTransparentBounces ) {

									break;

								}
								alphaDepth ++;
								let vmTravel = dot( vmPos - traceOrigin, ray.direction );
								traceOrigin = vmPos;
								rayStart += vmTravel;
								maxDist = select( 0.0, max( maxDist - vmTravel, 1e-6 ), maxDist > 0.0 );
								bounce --;
								// a ground reflection of the models only (background hidden) took the ground back for this box:
								// nothing was hit – count it again and let the next segment decide (shadow-catcher patch)
								if ( scMirrorTaken ) {

									resultColor += vec4f( scMirrorBg, 0.0 );
									scMirrorPending = true;

								}

							}
							${ rngNextBounce }();
							continue;

						}
