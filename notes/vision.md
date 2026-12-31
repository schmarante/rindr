# Future visions

## Distributed rendering (rendering on several computers)
**Being implemented – current state in `notes/distributed.md`.** Chosen: buckets with labels instead of splitting samples; a dynamic queue balances computers of different speed, denoising once over the whole picture. The considerations below remain as background.

Only worthwhile for final stills (high resolution/many samples) and animations – not for the interactive view (every camera movement = restart on all nodes, network latency eats the gain). The basis is the scene state (`scene-state.js`): model file + state JSON + HDRI determine a picture unambiguously.

**Still image: splitting samples** (not chosen – buckets, see above)
- Every node renders the *whole* picture with its own random seed, the coordinator averages weighted by sample count (4 nodes × 64 samples ≈ 256 samples in ¼ of the time).
- Advantages over tiles: no load imbalance (glass/dark corners more expensive than sky), GPUs of different speed can be mixed, the failure of a node costs only samples, the picture improves progressively, no seams – OIDN once at the end on the averaged picture.
- Network: one float picture per node and round (Full HD ~16–32 MB) + albedo/normals once for the denoiser.

**Animation: splitting frames** (implemented via the render manager, notes/distributed.md)
- Every node renders whole frames, the coordinator hands out frame numbers and collects the finished (denoised) pictures → image sequence.
- Rejected: camera flight through the saved views + turntable in the playback bar – the camera selection appeared with every animated .fbx and confused.

**Limits / open questions**
- Every node needs the whole model in GPU memory – does not help with models that are too large for one GPU.
- The same geometry everywhere: identical tessellation (same quality level, STEP kernel deterministic? – check).

## Light passes (light mix) and export with layers (EXR, PSD)
**Implemented** – stage 1 to 2, helper passes, EXR and PSD: see `notes/pathtracer.md` "Light passes" and `notes/export-ai.md`. Deviations from the plan below: passes only via the render window (EXR/PSD, as buckets, optionally distributed), not in the running HQ view; no window for mixing afterwards (strength/colour per source) – rejected, brings little; shadow pass = occluded direct light (not for alpha including ground shadow); with the megakernel the transparent PNG comes from one render with its own transmittance pass, without the megakernel from two runs against black/grey (`exportPasses`, distributed likewise – notes/pathtracer.md "Transparent PNG"). The plan remains as background:

**Stage 1 – per light source (light mix):** one pass per source – key light, fill light, ambient light, **HDRI** (light of the environment, also indirect: reflections, ground shadow), **background** separate from the HDRI light, emission. Individual parts of the HDRI (sun, pins of the HDRI editor) only conceivable later as own passes (with own HDRIs they are known).
- Kernel (`PathTracerMegaKernel.js`, via Vite patch like `rindr-bucket`): all light is added to `resultColor` at five places – lights hit forwards (index `li`), emission, direct lighting (NEE, `lightIndex`; `== lightsCount` = environment), environment on a miss after a bounce, background on the camera ray – at each the source is known → contribution additionally into the source's buffer (storage buffer `array<vec4f>` per pass instead of texture ping-pong; memory per pass at 4K ~130 MB → into the memory budget, `memory-budget.js`).
- Denoising: each pass individually (the sum must be right) – time × number of passes.
- Distributed: buckets deliver all passes (amount of data × number).

**Stage 2 – by light type:** diffuse, reflection, refraction, emission, background (classic compositing layers, sum = beauty). Deeper rework: mark the path at the first hit by the chosen material lobe; the direct lighting at the first hit needs the material evaluation (`bsdfEvalPdf`) separated by lobes. Then a shadow pass (light with/without occlusion) – in the plan also thought of for alpha including ground shadow in one run (implemented via the transmittance pass, see above).

**Helper passes (cheap):** alpha, depth, normals, albedo (the path tracer already computes normals/albedo for the denoiser), object/material ID masks.

**Output:** **EXR** multi-layer (linear, float – own writer like `png-encode.js`) as the main format; **PSD** with one layer per light source, blend mode Add, alpha channel + composite picture – only in **32 bit** is the sum right (8/16 bit: layers in sRGB, added too bright/washed out – there at most masks/helper layers); own writer after the open format description.


## SDF-based modelling (parked)
Idea: there is no modelling part yet – if one came, then directly SDF-based. The inspiration was a browser-based SDF modeller with a very fast path tracer (glass, refraction, Kuwahara-like smoothing and reduced resolution while moving).

**Considerations**
- RINDR only imports; everything loaded is in the end a triangle mesh (also STEP after tessellation). An SDF sample scene alone brings little (already fast, no glass, mesh fine enough) and would need the whole viewer twice – therefore only sensible together with a modelling part.
- **SDF as the modelling core:** rounding, smooth blending and boolean operations are trivial (the hardest with meshes), resolution-independent, exact normals (clean glass), scene = small description (fits the scene JSON), parameters changeable at any time; no natural UVs – fits the procedural materials with box/triplanar mapping.
- **Hybrid rendering (recommendation):** the SDF tree is the truth, a worker meshes it finely (dual contouring – sharp edges stay) → raster, path tracer, shadows, selection, materials, explosion, glTF export work at once. Later optionally direct raymarching of the SDF in the path tracer where it pays off (glass). Raymarching only would mean: every ray type (camera, light, shadow, shadow catcher, glass shadow, caustic photons, auxiliary data), the raster (depth, shadows, AO, highlight, section plane), UVs, scene graph, selection and export anew – and no export without meshing.
- SDF is not automatically faster: raymarching needs many steps per ray; fast with few soft shapes, with assemblies of thousands of parts a triangle BVH has the advantage.

**Possible entry point:** building blocks for staging imported models (RINDR's use case): cove/studio background, pedestal/plinth (round/square, rounded), primitives (sphere, box, cylinder, torus, capsule with rounding), blending with a transition and subtraction; the sample scene is already built from such shapes (`src/scripts/shapes/`: surfaces of revolution, spheres, rounded box, blended union – meshed on loading, notes/scene-state.md "Shapes"), they could be offered in the interface. Open question: staging building blocks or general modelling.
