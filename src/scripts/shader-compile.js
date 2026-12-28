// The one place to call renderer.compileAsync() from – compiles for the renderer state at the time of the call.
//
// three.js (r188) collects the objects synchronously, keeps the state (target, MRT, context) per queued item and builds
// each item in one go under it; pipelines compile in parallel. A pass may set its target, call this and restore the target
// right away, several passes in a row (notes/rendering.md).

/** renderer.compileAsync(scene, camera) for the current renderer state (target, MRT). `scene` may also be a single
 *  object of `targetScene` – only its subtree is compiled, lights and cache keys come from `targetScene`. */
export function compileAsync(renderer, scene, camera, targetScene = null) {
    return renderer.compileAsync(scene, camera, targetScene);
}
