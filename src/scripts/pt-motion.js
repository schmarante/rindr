// Bounce budgets of the path tracer kernel – uniforms read by the megakernel (Vite plugin rindr-glass-bounces in
// astro.config.mjs).
//   glassBounces: refractions that do not count as bounces (setting "Bounces refraction", PATHTRACING.refractionBounces):
//   glass needs one per surface (in, out, the next pane …) – with few bounces the paths ended inside and glass turned
//   black. While orbiting only 3 bounces are traced; the budget then also takes (bounces when standing still − bounces
//   while orbiting), so glass looks as when standing still while diffuse light stays cheap.
//   mirrors: 1 = smooth mirrors (metal, roughness < 0.1) share the budget – only while orbiting (chrome reflecting
//   chrome turned black); standing still they count as bounces (the setting is about refraction).
//   jitter / fixedJitter: point within the pixel of the camera ray (Vite plugin rindr-motion-jitter, megakernel and
//   wavefront) – fixedJitter 1 = the same offset `jitter` (0–1 per axis) for every pixel of this frame instead of a
//   random one per pixel: while orbiting with the upscaler with history (motion-upscale.js), which needs to know where
//   each sample was traced.
//   mediumKeep: highest survival chance of the Russian roulette inside scattering media and grid volumes
//   (medium-walk.patch.wgsl, volume-walk.patch.wgsl; the chance follows the throughput, this caps it). 0.98: 2 % of
//   the paths in a bright, dense medium are cut per event, the survivors weighted up. A cap of 0.999 (as in a native
//   renderer, Nov. 2026) was measured: same brightness, but about twice the time per sample in dense milk and more
//   noise at equal time – kept at 0.98. Test: ?mediumRR=0.999 (any cap 0.5–0.9999).
import { Vector2 } from 'three/webgpu';
import { uniform } from 'three/tsl';

export const PT_MOTION = {
    glassBounces: uniform(0, 'uint'),
    mirrors: uniform(0, 'uint'),
    jitter: uniform(new Vector2(0.5, 0.5)),
    fixedJitter: uniform(0, 'uint'),
    mediumKeep: uniform(Math.min(Math.max(Number(new URLSearchParams(globalThis.location?.search).get('mediumRR')) || 0.98, 0.5), 0.9999)),
};
