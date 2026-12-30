# Architecture: entry points, bundle, start

## Central files

- `src/scripts/app.js` – entry of the page: creates a `<rindr-player>` over the whole window on the app page (URL `?model`, `?samplescene`, `?hdr` → options), otherwise it only defines the element.
- `src/scripts/rindr-player.js` – the element (shadow root, markup `player/template.js`, styles `styles/player.css`) → `createPlayer(options)` from viewer.js.
- `src/scripts/runtime.js` – once per page: GPU adapter + WebGPURenderer (`getRuntime`), player registry + the only render loop (`addPlayer`, `usePlayer` – canvas per player through `CanvasTarget`), imports one after the other (`importTurn`).
- `src/scripts/player-slots.js` – shared shader uniforms per player (saved/written back on a switch).
- `src/scripts/shadow-dom.js` – event target, focus, layer/rectangle of the player.
- `src/scripts/player/features.js` – functions by attribute (details `notes/player.md`).
- `src/scripts/player/host-api.js` – the element's methods for the host page (on the internals of viewer.js); `player/part-paths.js` – parts by name path (also in the scene format); `player/frame.js` + `frame-proxy.js` – iframe fallback.
- `src/scripts/player-entry.js` + `vite.player.config.mjs` – the player as a build of its own (`npm run build` builds the app and `dist/player/<version>/`; how to embed it is described in `docs/player/`).
- `src/scripts/viewer.js` – `createPlayer()` (once per player; page-wide parts see `notes/player.md` "Stage 3"): scene, WebGPURenderer (requests the adapter's maximum for buffer sizes and textures per shader), GUI, render loop, status display.
  - Starts with an empty scene; open a file by drag & drop into the window (also several files/folders: main file STEP > GLB/glTF > .fbx/STL > PLY/SOG, the rest = textures/.bin; Gaussian splats see `notes/splats.md`).
  - `loadModel()` is shared by all formats, the queue `engine/import-queue.js` (`runLoad`, `openModel`, `addModel` in viewer.js) decides the order, what a newer request replaces and what a declined file means – without three.js or DOM. New model during an import (`openModel`): the running import is aborted (`loadAbort` = AbortController for reading files/fetch, `abortStepImport()` ends the worker pool, open worker requests end with AbortError → `loadModel` cleans up quietly). `model` is only taken over in `runLoad` (`nextModel`), never while a load is running (otherwise the old import reads the data of the new model).
  - `?debug` → `globalThis.__viewer` (among others `openModel`, `isLoading`), also the debug display bottom right (`debug-stats.js`: fps + CPU ms/frame, GPU memory in use according to `renderer.info.memory` – WebGPU does not give out the total VRAM –, JS heap/page including workers/`deviceMemory`, model triangles total/visible/unique, triangles + draw calls of the last frame; worker overview like a task manager – `worker-monitor.js`, details `notes/memory.md`). `?model=<file>` loads `public/models/<file>` (also .glb/.fbx).
  - If neither WebGPU nor WebGL2 starts, it shows the status line `status.noRenderer` instead of an empty page (checked headless with `--disable-webgl` + without `navigator.gpu`).
- `src/scripts/engine/` – parts of a player taken out of viewer.js. Loading: `import-queue.js` (order), `model-loading.js` (any format → scene, clearing away), `cad-loading.js` (STEP, drawings, solids, quality per part), `splat-scene.js`, `imported-scene.js` (lamps, cameras, environment of the file), `model-bounds.js` (extent, stray objects, first view), `import-notices.js` (questions, limits, notices). Files: `open-files.js` (what was dropped, own libraries), `scene-files.js` (open, save, package, GLB), `relink.js` (missing models and textures), `bcf-scene.js`. Pictures: `picture-export.js` (any size, transparent, light passes, distributed), `render-roles.js` (master, render client). Camera: `camera-flight.js`. The others: `notes/render-split.md`.
  - **How they are built:** `createX(ctx)` gets by name what it uses of the player; what changes (`rootGroup`, `model`, `viewMode` …) is read and set through `ctx.…` (getters/setters in viewer.js – never copied into a local: it would keep the old value). viewer.js takes the functions out under their names.
  - **Order in viewer.js:** the call stands behind the constants it hands over. A function of a module made further down is handed over as a call (`(...args) => name(...args)`) – named directly it fails at the start ("Cannot access … before initialization"), also when a constructor or a call at the start uses it already.
  - `importers.js`: the importers, loaded with the first file that needs them.
- `src/scripts/lifetime.js` – the end of a player: signal and clean-up steps, freeing GPU memory (`notes/player.md` "Releasing a player").
- `src/scripts/config.js` – central defaults, adjust here instead of in the modules: `PATHTRACING` (bounces, max. samples, resolution, glossy filter, denoise, FSR, megakernel, frameBudget, texture filtering, firefly clamp); `MATERIALS.editing` (on; `false` hides material editing: parameters, node editor, renaming, "+ New", "Copy" – list, library, drag & drop, assigning and deleting stay, existing graphs keep working); `MATERIALS.importExport` (`false` hides import/export); `IMPORT` (memory protection for STEP): `triangleBudget` 10 million, `triangleLimit` 30 million (unique triangles).

## Bundle and lazy loading

2.02 MB JS at the start (gzip 597 KB) – that is what the minimal player loads; an embedded player from the player build loads only ≈ 250 KB before its start, the viewer only on start (`notes/player.md` "Stage 4"). The app loads its functions (properties, material panel, setup, toolbar, gizmo …) in parallel with the GPU start (`notes/player.md` "Stage 2"). Principle: load only what is needed.

Loaded only on demand:
- glTF/.fbx loaders (`loadLibs` in mesh-importer.js), USD importer
- path tracer + OIDN + upscaler (~420 KB, `pathTracing.load()`: dynamic import, `requestIdleCallback` preloads after the start – creating takes ~10 ms, no freeze; `setScene` waits for it if need be; settings until then in `_settings`, FSR sharpness through `pathTracing.sharpness`)
- library categories (`loadLibraryPresets` in material-presets.js on the first look at "Library" – the basic presets stay: material types take their templates from there)
- language file of the active language only (+ German as fallback; `i18n.js` with top-level await)
- node editor, HDRI editor, asset window (+ loading from the network), image export, AI rendering, benchmark, debug display, splat mesh/scan analysis (with the first splat)

In viewer.js `lazy(create)` → `get()` (promise of the instance) / `now` (instance if already there – for calls that only matter with the window open); the asset window has a stand-in with the same interface.

Further levers: splat systems (composite/opacity/shadow/volumes are created at the start), TransformControls (22 KB), STEP importer. Analysis: `SOURCEMAP=1 npm run build` (astro.config) + bytes per source through source-map-js; check lazily loaded parts and the preloader headless (also with a throttled network).

## Preloader

index.astro `#preloader`, CSS only – no inline script because of the CSP: logo dark grey (#3a3a3a) with a soft shadow on the app's background (#171717 – same brightness as the app, no jump when fading out); blue fills clockwise through a conic mask (`@property --preloader-sweep`, runs towards ~74 % by itself). viewer.js `hidePreloader` completes it and fades out once frames really draw (`renderer.info.render.drawCalls` > 0 in 2 frames, at the latest 4 s after the first frame – otherwise a flat area shows between preloader and image), immediately if the renderer is missing or while waiting for the GPU.
