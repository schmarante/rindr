# Memory and device limits

Large models adapt to the computer instead of crashing the tab. Principle: **universal, not tuned to the development computer** – limits come from what the browser reports about the device; if the hardware is not enough or a feature is missing, there is a notice in the style of the panels.

## Why tabs crash

| Kind of memory | Limit | Exceeding it |
|---|---|---|
| JS heap (objects, normal arrays, strings) | Chrome: all JS heaps of a tab (main thread + workers) share **4 GB** – regardless of the RAM | crash, cannot be caught in JS |
| ArrayBuffer / SharedArrayBuffer / WASM | RAM and process limits | `RangeError`, or the system ends the tab |
| GPU | VRAM (cannot be queried) | `GPUOutOfMemoryError` / device lost – the tab stays (path tracing off) |

Measured (RTX 3080, Windows Chrome, memory of the renderer process):
- Large binary .fbx (668 MB, 23 million triangles): three.js' FBXLoader parses synchronously on the main thread (the page stops responding from ~8 s on) and builds normal JS arrays per polygon corner → 4.6 GB after 26 s, tab gone. **On every computer**, because of the 4 GB limit.
- Large STEP assembly (929 MB, one body with 79,000 faces): loaded, but up to **7.3 GB** – the jump came with tessellation (16 workers, each with its own heap), after that 4.7 GB. On computers with less RAM / many tabs = crash.

## Budget (`src/scripts/memory-budget.js`)

- `deviceMemoryGB()`: `navigator.deviceMemory` (rounded; older Chrome capped it at 8, current ones report e.g. 32; Firefox/Safari: missing → 4 assumed). Test: `?deviceMemory=2`.
- `memoryBudget()` = half the reported RAM, 0.75–6 GB (rest: system, browser, other tabs); in safe mode half of that.
- `triangleLimits(IMPORT)`: triangle budget/limit for opening = budget ÷ `BYTES_PER_TRIANGLE` (260 B: geometry, BVH, tangents, the path tracer's copy) – the values in config.js are the upper limit, smaller devices scale down (engine/import-notices.js `importLimits()`, `?debug&triangleBudget=…` overrides). Examples: 32 GB → limit 24.7 million, 8 GB → 16.5 million, 2 GB → 4.1 million.
- `workersWithin(perWorker, shared, max)`: worker count by budget instead of only by cores.
- `MemoryGate`: jobs only start when their estimated need, together with the running ones, fits into the limit (at least one always runs).

## Where it applies

- **STEP worker pool** (`poolSize` in step-importer.js): 450 MB per worker (measured: +370 MB peak per worker while tessellating), reserves 30 % of the budget for the results on the main thread + the file (SharedArrayBuffer); without isolation additionally one copy of the file per worker. `?workers=N` overrides. Large assembly: 7 workers by budget instead of 16 by cores, peak **4.9 GB** instead of 7.3 GB at the same load time (~54 s); for comparison 4 workers: 4.2 GB, 61 s.
- **BVH build** (`buildBVH`, also for mesh import): `MemoryGate` with 30 % of the budget, need per job ≈ 70 B/triangle + 40 B/vertex. Is reset when the pool ends (aborted jobs never release).
- **Edge rounding** (`EdgeSystem` in materials/edges.js, notes/materials.md): worker pool `workersWithin(256 MB, 0, min(4, cores / 2))`; a geometry of 400,000 triangles or more on as many workers as `workersWithin(triangles × 120 B)` allows (each holds the topology of the whole geometry); the input with isolation once as SharedArrayBuffer. The edge data of all geometries together at most `maxStorageBufferBindingSize` of the device.
- **.fbx**: own lean reader (mesh-import.md) – JS heap 9 MB instead of > 4 GB. Large .fbx: peak 5.6 GB (budget 6 GB) or 4.4 GB with `?deviceMemory=8`.
- **Mesh formats without tessellation levels** (glTF/.fbx/STL/PLY): after reading, the triangle count is known – above the limit `confirmLargeModel` (engine/import-notices.js, option `checkSize` of `importMeshFile`) asks before BVH and GPU upload: dialog "Very large model" with triangles, estimated need, main memory of the device; "Cancel" is preselected.
- **Very large files** (dropped file > half the budget): `confirmLargeFile` asks already before reading (only when opening, not when re-tessellating). Declined: what is shown stays, with its source (`model` changes only after the answer), its place in the scene file and its additional models; no `rindr-load`, `load()` rejects with `load-cancelled`. `confirmLargeModel` comes later: the old model is already cleared away then (the new one appears while loading), declining leaves an empty scene. `?model=` files: size only known after loading → only the triangle check.
- STEP with no way out (even "Coarse" above the limit): notice "Model too large for this device" (`showLimitError` → notice card instead of status line), automatically lowered quality likewise as a notice.

## GPU time (graphics card watchdog)

Not memory, but the same principle: Windows resets the GPU when a single submission runs ~2 s (`DXGI_ERROR_DEVICE_HUNG`, WebGPU device lost). Paths per submission and the resolution while orbiting follow the measured GPU time (timestamps), large kernels run in strips, device loss shows a notice with "Reload" – details notes/pathtracer.md "GPU time per submission".

## Detecting a crash (`src/scripts/load-guard.js`)

- During a load (engine/import-notices.js `guardedLoad` around `loadModel`/`loadExtraModel` in `runLoad`) `rindr.loading` sits in sessionStorage; removed when loading ends and on `pagehide` (reload, close = no crash).
- Several players per page (notes/player.md, Stage 3): the marker is a list of all running loads of the page (each removes only itself at the end – `beginLoad` returns the end function) and is read once when the module loads, not per player (otherwise a player starting later took a neighbour's load for a crash); with several the largest counts as the cause, the first player shows the notice. Check: `tools/player-check/activate.js` (crash simulation).
- Still there at start → notice "Last load was interrupted" (+ main memory of the device), the model gets `rindr.safeLoad`. A `?model=` model is then **not** reopened automatically (crash loop), the notice offers "Open sparingly"; dropped files: "Drop the file again".
- Safe mode at the next opening of the same file (name + size): half the budget (fewer workers, smaller gate, smaller triangle limits), STEP starts at the coarsest level, notice "Safe mode"; after that normal again.
- Checked: marker set + reload → notice, no automatic opening, "Open sparingly" → quality "Coarse", afterwards both markers empty.

## Notices and dialogs

- `src/scripts/notice.js` `showNotice({ id, icon, title, message, actions, timeout })`: cards at the top centre, panel style (`bg-black/60`, blur), symbol (warning amber / info sky), buttons, ✕; the same `id` replaces.
- Error messages always come as a notice card: `showError(err, { name | title })` in viewer.js (not `status.error` in the status line) – card "Could not load "Name"" (or title for path tracing, open/save scene) with the message; if the scene is empty afterwards, the start hint comes back.
- `dialog.js` `choiceDialog({ title, message, icon, facts, buttons })`: several answers, warning/info symbol in the header, facts block (label/value), Esc/click next to it = button with `cancel`.
- Further notices: "HQ not available" (no WebGPU, on clicking the dimmed HQ button – `ViewModeBar.set({ unavailable })` leaves it clickable, `disabled` only with splats; WebGPU present but no adapter = `webgpuBlocked` from runtime.js: after a reset Chrome sometimes does not release the graphics card until a complete browser restart (observed: after reload "no WebGPU", only a restart of Chrome helps) → text "Close the browser completely … chrome://gpu", after a reset in this tab right at start, then without "Graphics card ready again"; checked with `requestAdapter` → `null`), "Loaded without animation" (large animated .fbx via the lean reader).
- **GPU buffers of attributes:** `attribute.dispose()` releases the buffer (forgotten ones are released by three.js via `FinalizationRegistry` once the attribute has been garbage-collected). Replaced storage buffers are released immediately: adaptive sampling (block buffer on size change, `dispose()`), bucket buffer when growing (`distributed/bucket.js`), Gaussians in the splat volume (via `attribute.dispose()`, not the private `renderer._attributes`), edge data (`edges.js`, `dispose?.()`).
- **Render memory** (`render-memory.js`): track buffers and textures on the shared renderer device after renderer initialization, including layers, mips and sample count. Account for explicit destruction immediately, abandoned resources on collection. The accelerator's `mirrorBytes` adds copies held on this computer by either native backend. `pathTracing.diagnostics().memory` reports live and peak WebGPU payload, current mirror estimate, scratch allowance, binding limit and the session's reduced window ceiling.
- These are workload estimates. WebGPU gives no free VRAM count. Driver overhead, native acceleration structures, staging outside the device hooks and other applications are unknown. Use at most a sixth of the remaining tab budget (base capped at 3 GiB), clamped to 48–448 MiB for temporary work (buckets; they cannot shrink after a failure). Denoising can, so it counts with the full budget: half of what is left for the whole picture, a sixth (at most 448 MiB) for a window. After a GPU reset use the small allowance. `?deviceMemory=2` exercises the small-RAM case. Device limits constrain individual storage bindings independently.
- **Large exports**: OIDN uses overlapping windows under pressure, for both normal and layered pictures (notes/pathtracer.md). Error scopes close synchronously. An allocation failure lowers the window ceiling in `sessionStorage` (`rindr.denoiseEdge`). The GPU reset path remains separate. Active layers, the full accumulation and the output still have to fit. EXR/PSD guide and readback bands are released after use.
- **Firefox** (observed with Firefox 159 under Windows: "no WebGPU"): `navigator.gpu` is there, `requestAdapter()` returns `null` with every option (also without `powerPreference`, with `forceFallbackAdapter`) – checked only in headless Firefox via WebDriver BiDi; RINDR then runs in the WebGL2 fallback without HQ. Cause in the browser (blocklist/driver, `about:support` → WebGPU), not in the request.
- **Integrated graphics** (computers with iGPU and own card): runtime.js requests `powerPreference: 'high-performance'` (adapter + renderer), the browser does not have to comply (Chrome reports in the console: currently ignored under Windows, crbug 369219127 – there it often gets the iGPU no matter what the page wants – reliable only via the Windows graphics settings "High performance" for the browser, the driver control panel or `chrome://flags/#force-high-performance-gpu`). `src/scripts/gpu-info.js`: `gpuLabel(info)` (description, otherwise vendor + architecture) – shown in "About" (row "Graphics", `buildAbout({ gpu })`) and in the debug display; `looksIntegrated(info)` guesses, because WebGPU has no "integrated" property (`info.type` only with the browser's developer features): Intel architectures with "hp" (gen-12hp, xe-2hpg) = own card, otherwise integrated; AMD only via the description (mostly empty → unknown, no notice); devices with only one chip (Apple, mobile devices) → unknown. On `true` the notice `gpu.integrated` at start (Windows steps or general, plus "screen on the mainboard"), "Don't show again" remembers the chip (`localStorage` `rindr.gpuIntegratedHint`) – a different chip asks again. Checked in Windows Chrome: real card → "nvidia ampere" (also with `low-power`), no notice; faked Intel iGPU (`GPUAdapter.prototype.info` overwritten) → notice, gone after "Don't show again".
- Texts: `memory.*`, `feature.*` in both language files.

## Worker overview (debug display)

Like a task manager: how many workers are running and how heavily they are loaded.

- `src/scripts/worker-monitor.js` (first import of viewer.js, only with `?debug` – replaces `Worker` with a subclass before anything starts one) records every worker (name, start, end via `terminate()`, messages per direction). Load: own module workers (same origin) start via a blob bootstrap (`import` of `worker-probe.js`, then of the real module) – the probe wraps `self.onmessage`/message listeners and reports the begin/end of every message (`__rindrProbe`, intercepted on the main page with `stopImmediatePropagation` before the app's handlers see them; async handlers count until their promise ends) → busy time live, also during a long computation.
- Display (`debug-stats.js` `_renderWorkers`, like fps & co. every 0.1 s; triangles are counted every 0.5 s, page memory every 5 s): "Workers n active · m started · k cores", below it one tile per living worker (four per row): semicircle in the preloader's blue, filled according to load (share of the time since the last update, SVG arc with `pathLength` 100 + `stroke-dasharray`, linear transition across the interval), % in the middle, name, jobs · memory, details as a tooltip; without measurement an empty arc with "–" and messages. Tiles are reused per worker and only re-sorted when the set changes (moving in the DOM restarts the transition).
- Interval 100 ms – measured (RTX 3080, STEP import with 9 workers, 8 s main thread each): one update ≈ 0.25 ms script; 250/100 ms practically free, 50 ms +0.3 s script, every frame +0.3 s script + 0.26 s layout/style (~8 % of the frame budget, too much on weak devices) and the load then only jumps between 0 and 100 %; slower shows too little.
- Identical names numbered (STEP pool), at most 16 tiles, ended ones summarised (count, seconds computed). With `?debug` the settings menu opens at start (viewer.js).
- Workers of the three.js loaders (Draco/KTX2: classic/blob) without measurement, only messages. Memory per worker from `measureUserAgentSpecificMemory` (breakdown `DedicatedWorkerGlobalScope` by URL = blob URL of the bootstrap) – only arrives with the page measurement (the browser measures at the next garbage collection, first values after ~20–40 s).
- All own `new Worker` have a `name` (step, grass, cloud, hdr-decode, studio-hdri, hdri-editor, fbx, max, ifc, splat-load/-parse/-sort …) – also appears in the DevTools.
- Pitfall: Vite embeds small files as a `data:` URL – the build's CSP blocks `import` of `data:` in the worker → probe via `?url&no-inline`.
- Observation: after a STEP import the pool workers stay alive (9 with 24 cores, small test model).

## Open

- Several players: `modelBytes` (memory-budget.js) – what a player's models hold: every geometry once (the path tracer packs a shared geometry once too, an instance is a record of ~140 bytes) × `BYTES_PER_TRIANGLE`, plus 4 KB per mesh. Measured on a CAD assembly (1,512 meshes, 276 geometries, 12.7 million triangles, 6.6 million of them different): 1.73 GB estimated, the page grew by 0.67 GB in the raster view and 1.18 GB with HQ; counted per mesh it was 3.3 GB.
- The peak with the large .fbx is after the BVH build (GPU upload: three.js keeps CPU copies of the attributes) – further lever: release CPU copies after the upload.
- No browser reports free memory; `performance.measureUserAgentSpecificMemory()` (with isolation) is too slow for steering, only for display (debug-stats.js).
