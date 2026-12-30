// STEP and mesh importers: loaded with the first file of their kind (notes/player.md "lean"); the mesh importer brings
// the STEP importer along (shared worker pool) – both module references kept for synchronous calls (abort, release).
// Page-wide: every player uses the same ones.
export let stepModule = null, meshModule = null;   // null until loaded
export const loadStepImporter = () => import('./step-importer.js').then(m => (stepModule = m));
export const loadMeshImporter = () => Promise.all([import('./mesh-importer.js'), loadStepImporter()]).then(([m]) => (meshModule = m));
// the splat loader (file type check, worker) with the first .ply/.sog
export const loadSplatLoader = () => import('./splat/splat-loader.js');
