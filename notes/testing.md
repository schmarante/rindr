# Test environment

- **Real GPU:** Claude runs outside the container (WSL2, RTX 3080); commands in the container through `ddev exec` (e.g. `ddev exec npm run build`), page at https://rindr.dev.dasachtegebot.local/ (serves `dist/`). WSL has no Vulkan driver for the GPU → remote-control Windows Chrome: `"/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe" --headless=new --remote-debugging-port=9333 --user-data-dir='<Windows temp>\rindr-cdp-<name>' --ignore-certificate-errors --enable-unsafe-webgpu --window-size=1600,900` (WSL with mirrored networking → `puppeteer-core@21` with `browserURL: http://127.0.0.1:9333`; Node on the host is v16).
  - New profile name = cold shader cache (first visit). End it through CDP `browser.close()` (never by process name – the user's Chrome is running too).
  - fps without the 60 Hz limit: additionally `--disable-gpu-vsync --disable-frame-rate-limit`. Comparisons as A/B on the same page (runtime switch); separate loads scatter by ±20 %.
  - Measuring stalls: `longtask` PerformanceObserver (main thread) + rAF gaps (GPU process blocked, e.g. synchronous pipelines) + `[Stall]` messages with `?debug`. Causes through a CPU profile (`Profiler` over CDP; for readable names temporarily `vite.build.minify: false`) and a Chrome trace (categories `gpu`, `disabled-by-default-gpu.dawn`: `CompileShaderDXC` on `CrGpuMain` = blocking).
- **"Device lost" on Linux with Wayland + Vulkan:** the browser itself warns at the start that the combination is not compatible. Seen once with driver errors before it ("could not create backing", "Unsupported external semaphore handle type"), not reproduced in a long stress run. Compare with `--ozone-platform=x11` or without Vulkan before looking for the cause in RINDR.
- **Software GPU:** headless Chrome with WebGPU through SwiftShader (puppeteer in the scratchpad, missing libs through `apt-get download` + `dpkg -x`, `LD_LIBRARY_PATH`; flags `--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --use-angle=swiftshader --no-sandbox`). A screenshot with the ground projection on (~4 fps) → "Target closed" – the test environment, not the app (smaller window, or check the status instead of the image).
- **Test trap:** if a puppeteer script aborts (timeout), its tab stays open and keeps rendering in the background – several such tabs share the GPU (false stalls, fps too low). Before measuring, close open tabs of the page through CDP (`browser.pages()` → `page.close()`). After a rebuild the test profile sometimes still served old chunks from the cache – before tests CDP `Network.clearBrowserCache`.
- **Logic without a browser:** as a test in `scripts/test/` where it stays useful, otherwise Node scripts in the scratchpad.

## Automated tests (`npm test`, `scripts/test/`)

- Node's own test runner, no packages. **Run all of them locally before every push to `master`** (`npm run build`, `npm test`, with a graphics card also `TEST_GPU=1 npm test`) – the deployment runs none: in software on its four cores they take many minutes and ran into their time limits. One file after the other
  (`--test-concurrency=1`): each browser renders in software on all cores – several at once slow each other down (single tests up to
  seven times as long).
  Only the sample scene as a model: it is in git and touches import, materials, lights, environment and saved state.
- On Windows: Node 22 or newer and `CHROME` set to the browser's path. With administrator rights Chrome hands over to a second process
  without them and ends at once ("The browser ended (0)") – hence `--do-not-de-elevate`.
- `render-master.test.mjs` (master with simulated clients and with the real render client), `import-queue.test.mjs`, `memory-budget.test.mjs`, `splat-source.test.mjs`, `hidden-groups.test.mjs`: without a browser.
- `formats.test.mjs`: loading and everything around it with small files made by the test (`sample-files.mjs`: STEP, DXF, IFC, splats, OBJ – no model files in git) – re-tessellating, second model, BCF viewpoint, relinking a texture, package, GLB, own library, camera flights, picture export. A new format: a small file there and a test here.
- `glass.test.mjs`: glass and metal of the raster view: a ball as a lens, a floor in chrome (also outside the picture), glass light on the ground, edge wear, no pass without glass or metal, a browser without WebGPU. It waits for the finer studio light first – that builds every shader anew and hid a wrongly built one.
- `players.test.mjs`: embedded players (`dist/player/`) on a page that counts listeners, timers, workers and GPU objects (`players-page.mjs`; `window.traceGpu = true` also keeps the place each was made) – ended and made again, moved, next to each other. In software with the model only: the whole scene takes minutes.
- `app.test.mjs`: `dist/` in a headless Chrome (`browser.mjs`: server, DevTools protocol) – opening, saving and loading, materials, undo, declined and replaced imports, errors. Missing browser or build: skipped, with `CI` set an error.
- Software rendering by default (SwiftShader has WebGPU: the same on every computer). The sample scene opens in HQ – about 1 frame/s in software, therefore the tests switch to the default view right after loading. `TEST_GPU=1`: graphics card, plus the tests that path trace (among them a second page as render client); on Linux in a window beside the screen, headless Chrome finds no adapter there.
- In the sample scene most parts are locked: `setMaterial` leaves them alone without an error – take the part named in the test.
- A file too large for the device: a small file whose `size` is overridden, handed to `openModel` (`load({ files })` keeps it too; a drop makes a new file object and loses it).
- Internal checks with own models: local, in `tests/` (not in git, like the models – do not name them here).

## Baselines (`scripts/test/baseline.mjs`)

Import, frame times while orbiting, first HQ sample, export (1280 × 720, 64 samples), highest memory of the page's process; cold = new
browser profile and empty driver cache. Not a test – compare before and after a change on the same computer, nothing else on the GPU.
RTX 3070 Ti, Linux, 75 Hz screen:

| | Sample scene, cold | warm | CAD assembly (374 MB STEP, 1,453 parts), cold | warm |
|---|---|---|---|---|
| Import | – | – | 14.9 s | 12.7 s |
| Frame (median, 95 %) | 13.3 ms | 13.3 ms | 13.3 ms | 13.3 ms |
| First HQ sample | 20 s | 0.5 s | 7.9 s | 3.5 s |
| Export, second one | 1.7 s | 1.9 s | 1.1 s | 1.1 s |
| … with the accelerator (Linux) | 0.7 s | | 0.5 s | |
| Memory of the page | 1.0 GB | 1.0 GB | 3.7 GB | 4.0 GB |

- The frame time is the screen's rate: it shows only drops, not the headroom.
- The accelerator translates its kernel in the background, the browser computes until then – a picture taken earlier is the browser's
  (the script waits until all samples come from it). Against the browser's picture: CAD 0.09 %, sample scene 0.6 % RMSE; two browser runs of
  the CAD assembly differ by up to 0.9 %.
