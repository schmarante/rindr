// Update to three-gpu-pathtracer 0.0.30 / three-mesh-bvh 0.10.0 (docs/pathtracer.md "Update 0.0.30"): the Vite patches of
// astro.config.mjs already ported to the new kernels. astro.config.mjs runs only these; runtime code that relies on a
// patch's struct fields or functions (pt-guides.js …) asks here. Once every patch is ported this file goes again.
// (ptStandIn: the stand-ins and kernel features are RINDR's shading model now – pt-shading.js; the marble glow part of
// the old patch comes with the special materials)
export const PT_PORTED = new Set(['progress', 'nanGuard', 'glassBounces', 'bucket', 'motionJitter', 'edges', 'soap', 'shadowCatcher',
    'gaussians', 'glassShadow', 'caustics', 'openPbr', 'adaptive', 'textureLod', 'cloud', 'wool', 'curves']);
export const ported = name => PT_PORTED.has(name);
